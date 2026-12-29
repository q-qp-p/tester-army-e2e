import { runInNewContext } from 'node:vm';
import { assert, describe, expect as vexpect, it } from 'vitest';
import { z } from 'zod';
import { publishAttempt } from '../../src/expect/attempt.ts';
import { PollScope, runInPollScope } from '../../src/expect/poll-scope.ts';
import { SoftFailures } from '../../src/expect/soft.ts';
import { DEFAULT_PASS_OPTIONS } from '@e2e-dev/core/lib/config/validate';
import { serializeError, TestError } from '@e2e-dev/core/lib/internal/errors';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { expect as e2eExpect } from '../../src/expect/index.ts';

function thrownBy(run: () => unknown): TestError {
  let error: unknown;
  try {
    run();
  } catch (cause) {
    error = cause;
  }
  assert(error instanceof TestError, 'expected the matcher to throw a TestError');
  return error;
}

function failsWith(run: () => unknown, message: string): void {
  const error = thrownBy(run);
  vexpect(error.code).toBe('ASSERTION_FAILED');
  vexpect(error.message).toBe(message);
}

function refusedWith(run: () => unknown, message: string): void {
  const error = thrownBy(run);
  vexpect(error.code).toBe('INVALID_ARGUMENT');
  vexpect(error.message).toBe(message);
}

async function rejectionOf(promise: Promise<unknown>): Promise<TestError> {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  vexpect(error).toBeInstanceOf(TestError);
  return error as TestError;
}

async function rejectsWith(promise: Promise<unknown>, message: string): Promise<void> {
  const error = await rejectionOf(promise);
  vexpect(error.code).toBe('ASSERTION_FAILED');
  vexpect(error.message).toBe(message);
}

function liveAttempt(soft = new SoftFailures()): { cut: AbortController; end: AbortController } {
  const cut = new AbortController();
  const end = new AbortController();
  publishAttempt(
    { attemptId: 'attempt', testKind: 'test', assertionTimeout: 5000, budget: new AttemptBudget(cut.signal, new Deadline(10_000)), soft, toPass: DEFAULT_PASS_OPTIONS, pollIntervals: DEFAULT_PASS_OPTIONS.intervals, recordSecondaryError: () => undefined },
    end.signal,
  );
  return { cut, end };
}

class Order {
  constructor(readonly id: number) {}
}

class PaymentError extends Error {}

function declined(): never {
  throw new PaymentError('card declined');
}

describe('unordered collection equality', () => {
  it('compares collection subclasses by entries except in strict equality', () => {
    class Tags extends Set<string> {}
    class Inventory extends Map<string, number> {}
    for (const [actual, expected] of [
      [new Tags(['paid']), new Set(['paid'])],
      [new Inventory([['sku', 1]]), new Map([['sku', 1]])],
    ] as const) {
      e2eExpect(actual).toEqual(expected);
      e2eExpect({ collection: actual }).not.toStrictEqual({ collection: expected });
    }
  });

  it('requires distinct matches for structurally equal Set entries and Map keys', () => {
    const a = { sku: 'A' };
    const copy = { ...a };
    const missing = { sku: 'B' };
    for (const [left, right] of [
      [new Set([a, copy]), new Set([a, missing])],
      [new Map([[a, 1], [copy, 1]]), new Map([[a, 1], [missing, 1]])],
    ] as const) {
      e2eExpect(left).not.toEqual(right);
      e2eExpect(right).not.toEqual(left);
      e2eExpect({ lines: left }).not.toMatchObject({ lines: right });
      e2eExpect({ lines: left }).not.toStrictEqual({ lines: right });
      e2eExpect(() => {
        throw Object.assign(new Error('rejected'), { lines: left });
      }).not.toThrow(e2eExpect.objectContaining({ lines: right }));
    }
  });

  it('ignores an unrequested next getter when matching a Map value by subset', () => {
    const row = {
      id: 1,
      get next(): never {
        throw new Error('unexpected getter');
      },
    };
    const rows = new Map([['row', row]]);
    e2eExpect(rows).toMatchObject(new Map([['row', { id: 1 }]]));
    e2eExpect(rows).not.toMatchObject(new Map([['row', { id: 2 }]]));
  });

  it('ignores a prototype next getter when comparing Set entries', () => {
    class Row extends Order {
      get next(): never {
        throw new Error('unexpected getter');
      }
    }
    e2eExpect(new Set([new Row(1)])).toEqual(new Set([new Row(1)]));
    e2eExpect(new Set([new Row(1)])).not.toEqual(new Set([new Row(2)]));
    class IterableRow extends Row {
      [Symbol.iterator](): Iterator<number> {
        return [this.id].values();
      }
    }
    e2eExpect(new Set([new IterableRow(1)])).toEqual(new Set([new IterableRow(1)]));
    e2eExpect(new Set([new Proxy(new IterableRow(1), {})])).toEqual(new Set([new Proxy(new IterableRow(1), {})]));
  });

  it('skips unrelated iterator methods when next is not callable', () => {
    class Row extends Order {
      [Symbol.iterator](): never { throw new Error('unexpected iterator'); }
    }
    const own = { id: 1, next: null, [Symbol.iterator](): never { throw new Error('unexpected iterator'); } };
    Object.defineProperty(Row.prototype, 'next', { value: null });
    for (const row of [own, new Row(1)]) {
      e2eExpect(new Map([['row', row]])).toMatchObject(new Map([['row', { id: 1, next: null }]]));
    }
  });

  it('matches requested fields on proxied collections whose iterators reject the proxy', () => {
    for (const collection of [new Map(), new Set()]) {
      const row = new Proxy(Object.assign(collection, { id: 1 }), {});
      e2eExpect(new Set([row])).toMatchObject(new Set([{ id: 1 }]));
      e2eExpect(new Set([row])).not.toMatchObject(new Set([{ id: 2 }]));
    }
    const bytes = new Map([['x', new Proxy(new Uint8Array([42]), {})]]);
    e2eExpect(bytes).toMatchObject(new Map([['x', { 0: 42 }]]));
    e2eExpect(bytes).not.toMatchObject(new Map([['x', { 0: 41 }]]));
  });

  it('leaves the iterator method of a proxy without next uncalled', () => {
    let calls = 0;
    const row = (id: number) => new Proxy({ id, [Symbol.iterator]() { calls += 1; return [id].values(); } }, {});
    e2eExpect(new Map([['row', row(1)]])).toMatchObject(new Map([['row', { id: 1 }]]));
    vexpect(calls).toBe(0);
  });

  it('surfaces a TypeError thrown by the iterator method of a proxied iterator', () => {
    const next = () => ({ done: true, value: undefined });
    const row = new Proxy({ id: 1, next, [Symbol.iterator](): never { throw new TypeError('broken iterator'); } }, {});
    vexpect(() => e2eExpect(new Map([['row', row]])).toMatchObject(new Map([['row', { id: 1 }]]))).toThrow('broken iterator');
  });

  it('replays iterators that expose next through a proxy getter', () => {
    const iterator = (id: number) => {
      const items = [id].values();
      return new Proxy({}, {
        get(target, key, receiver) {
          if (key === Symbol.iterator) return () => receiver;
          if (key === 'next') return () => items.next();
          return Reflect.get(target, key, receiver);
        },
      });
    };
    e2eExpect(new Set([iterator(1), iterator(2)])).toEqual(new Set([iterator(2), iterator(1)]));
  });

  it('replays iterators whose next is only readable through a proxy, directly or by inheritance', () => {
    const hidden = () => false;
    const refused = (_target: object, key: PropertyKey) => {
      if (key === 'next') throw new Error('unexpected membership check');
      return false;
    };
    for (const has of [hidden, refused]) {
      const iterator = (id: number) => {
        const items = [id].values();
        const get = (target: object, key: PropertyKey, receiver: unknown): unknown => {
          if (key === Symbol.iterator) return () => receiver;
          return key === 'next' ? () => items.next() : Reflect.get(target, key, receiver);
        };
        return new Proxy({}, { get, has });
      };
      const inherited = (id: number) => Object.create(iterator(id)) as object;
      for (const entry of [iterator, inherited]) {
        e2eExpect(new Set([entry(1), entry(2)])).toEqual(new Set([entry(2), entry(1)]));
        e2eExpect(new Set([entry(1)])).not.toEqual(new Set([entry(2)]));
      }
    }
  });

  it('replays an iterator that returns its next method from a getter', () => {
    class Items {
      private readonly items: Iterator<number>;
      constructor(id: number) { this.items = [id].values(); }
      get next() { return () => this.items.next(); }
      [Symbol.iterator]() { return this; }
    }
    e2eExpect(new Set([new Items(1), new Items(2)])).toEqual(new Set([new Items(2), new Items(1)]));
    e2eExpect(new Set([new Items(1)])).not.toEqual(new Set([new Items(2)]));
  });

  it('matches a proxied row whose hidden next getter throws', () => {
    const row = (id: number) => new Proxy({ id, [Symbol.iterator]: () => [id].values() }, {
      get(target, key, receiver) {
        if (key === 'next') throw new Error('unexpected getter');
        return Reflect.get(target, key, receiver);
      },
    });
    e2eExpect(new Map([['row', row(1)]])).toMatchObject(new Map([['row', { id: 1 }]]));
    e2eExpect(new Map([['row', row(1)]])).not.toMatchObject(new Map([['row', { id: 2 }]]));
  });

  it('preserves shared iterator entries and reads an iterator the same on every comparison', () => {
    const shared = [1, 2].values();
    e2eExpect(new Set([shared, {}])).toEqual(new Set([shared, {}]));
    e2eExpect(new Map<object, number>([[shared, 1], [{}, 2]])).toEqual(new Map<object, number>([[shared, 1], [{}, 2]]));
    vexpect([...shared]).toEqual([1, 2]);
    const key = {};
    e2eExpect(new Map([[key, [1, 2].values()]])).not.toEqual(new Map([[key, [3, 4].values()]]));
    const iterators = (...items: number[]): Set<unknown> => new Set(items.map((item) => [item].values()));
    e2eExpect(iterators(1, 2, 3)).toEqual(iterators(3, 1, 2));
    e2eExpect(iterators(1, 2)).not.toEqual(iterators(1, 3));
    e2eExpect(new Set([{ rows: [1].values() }, { rows: [2].values() }])).toEqual(new Set([{ rows: [2].values() }, { rows: [1].values() }]));
  });

  it('reads an iterator entry to its end once, own properties and a self-reference included, and refuses an endless one', () => {
    let closed = 0;
    const rows = function* (first: unknown): Generator {
      try {
        yield first;
        yield 2;
      } finally {
        closed += 1;
      }
    };
    e2eExpect(new Set([rows(1)])).not.toEqual(new Set([rows(9)]));
    vexpect(closed).toBe(2);
    const tagged = (tag: string): object => Object.assign(rows(1), { tag });
    e2eExpect(new Set([tagged('a')])).toEqual(new Set([tagged('a')]));
    e2eExpect(new Set([tagged('a')])).not.toEqual(new Set([tagged('b')]));
    const looped = (): object => {
      const holder: { self?: object } = {};
      holder.self = (function* () {
        yield holder.self;
      })();
      return holder.self;
    };
    e2eExpect(new Set([looped()])).toEqual(new Set([looped()]));
    const endless = function* (): Generator<number> {
      for (;;) yield 1;
    };
    vexpect(thrownBy(() => e2eExpect(new Set([endless()])).toEqual(new Set([endless()]))).code).toBe('INVALID_ARGUMENT');
  });

  it('can move an earlier match to accommodate a more specific expectation', () => {
    e2eExpect(new Set([{ id: 1 }, { id: 2 }])).toEqual(new Set([e2eExpect.any(Object), { id: 1 }]));
    e2eExpect(new Map([[{ id: 1 }, 'a'], [{ id: 1 }, 'b']]))
      .toEqual(new Map([[{ id: 1 }, 'b'], [{ id: 1 }, 'a']]));
  });

  it('compares entries that refer back to their collections', () => {
    const left = new Set<unknown>();
    const right = new Set<unknown>();
    left.add({ parent: left });
    right.add({ parent: right });
    e2eExpect(left).toEqual(right);
    right.clear();
    right.add({ parent: new Set() });
    e2eExpect(left).not.toEqual(right);
  });
});

describe('toStrictEqual', () => {
  it('tells an undefined property, an array hole, and a class from what toEqual accepts', () => {
    e2eExpect(new Order(1)).toStrictEqual(new Order(1));
    e2eExpect({ id: 1 }).toStrictEqual({ id: e2eExpect.any(Number) });
    e2eExpect({ a: 1, b: undefined }).toEqual({ a: 1 });
    failsWith(() => e2eExpect({ a: 1, b: undefined }).toStrictEqual({ a: 1 }), 'expected { a: 1, b: undefined } to strictly equal { a: 1 }');
    const sparse: unknown[] = [];
    sparse[1] = 1;
    e2eExpect(sparse).toEqual([undefined, 1]);
    failsWith(() => e2eExpect(sparse).toStrictEqual([undefined, 1]), 'expected [ <1 empty item>, 1 ] to strictly equal [ undefined, 1 ]');
    e2eExpect(new Order(1)).toEqual({ id: 1 });
    failsWith(() => e2eExpect(new Order(1)).toStrictEqual({ id: 1 }), 'expected Order { id: 1 } to strictly equal { id: 1 }');
    failsWith(() => e2eExpect({ id: 1 }).not.toStrictEqual({ id: 1 }), 'expected { id: 1 } not to strictly equal { id: 1 }');
  });

  it('prints on one line, with an asymmetric matcher as its description', () => {
    failsWith(
      () => e2eExpect([1, 2, 3, 4, 5, 6, 7, 8]).toStrictEqual([1]),
      'expected [ 1, 2, 3, 4, 5, 6, 7, 8 ] to strictly equal [ 1 ]',
    );
    failsWith(
      () => e2eExpect({ id: 'a', lines: [1] }).toStrictEqual({ id: e2eExpect.any(Number), lines: [e2eExpect.closeTo(1)] }),
      "expected { id: 'a', lines: [ 1 ] } to strictly equal { id: Any<Number>, lines: [ CloseTo 1 (2 digits) ] }",
    );
  });
});

describe('a strict failure message', () => {
  it('prints a long string whole, so the runner can redact a secret in it', () => {
    const token = 'k'.repeat(400);
    failsWith(() => e2eExpect({ token }).toStrictEqual({ token: 'x' }), `expected { token: '${token}' } to strictly equal { token: 'x' }`);
    failsWith(() => e2eExpect(token).toBeInstanceOf(Order), `expected '${token}' to be an instance of Order`);
  });

  it('prints an error without its stack, at any depth, and does not call a getter', () => {
    failsWith(() => e2eExpect(new TypeError('boom')).toBeInstanceOf(PaymentError), 'expected [TypeError: boom] to be an instance of PaymentError');
    const holder = Object.assign(new Order(1), { failures: new Map([['a', [new TypeError('boom')]]]) });
    failsWith(
      () => e2eExpect(holder).toStrictEqual({}),
      "expected Order { id: 1, failures: Map(1) { 'a' => [ [TypeError: boom] ] } } to strictly equal {}",
    );
    const lazy = {
      get body(): never {
        throw new Error('body is unavailable');
      },
    };
    failsWith(() => e2eExpect(lazy).toBeInstanceOf(Order), 'expected { body: [Getter] } to be an instance of Order');
  });

  it('prints a Map or a Set of another realm like its own, and a value that holds itself', () => {
    const foreign = runInNewContext('new Set([1])') as Set<unknown>;
    foreign.add(e2eExpect.any(Number));
    vexpect(thrownBy(() => e2eExpect(foreign).toBeInstanceOf(Order)).message).toContain('{ 1, Any<Number> }');
    const foreignMap = runInNewContext('new Map()') as Map<string, unknown>;
    foreignMap.set('a', new TypeError('boom'));
    vexpect(thrownBy(() => e2eExpect(foreignMap).toBeInstanceOf(Order)).message).toContain("{ 'a' => [TypeError: boom] }");
    const order: { id: number; self?: unknown } = { id: 1 };
    order.self = order;
    failsWith(() => e2eExpect(order).toBeInstanceOf(Order), 'expected <ref *1> { id: 1, self: [Circular *1] } to be an instance of Order');
  });
});

describe('an error in a failure message', () => {
  it('reads by its class and message, with the own properties equality compares and its cause', () => {
    const failed = (status: number): Error => Object.assign(new PaymentError('failed'), { status });
    failsWith(
      () => e2eExpect(failed(404)).toEqual(failed(500)),
      'expected [PaymentError: failed] {"status":404} to equal [PaymentError: failed] {"status":500}',
    );
    failsWith(() => e2eExpect({ error: new RangeError('') }).toEqual({}), 'expected {"error":"[RangeError]"} to equal {}');
    failsWith(
      () => e2eExpect<unknown>(new Error('outer', { cause: new TypeError('inner') })).toBe(1),
      'expected [Error: outer] {"cause":"[TypeError: inner]"} to be 1',
    );
  });

  it('ends at an error that holds itself, directly or through another', () => {
    const own = Object.assign(new Error('fail'), { self: undefined as unknown });
    own.self = own;
    failsWith(() => e2eExpect<unknown>(own).toBe(1), 'expected [Error: fail] {"self":"[Circular]"} to be 1');
    const [first, second] = [Object.assign(new Error('a'), { other: undefined as unknown }), Object.assign(new Error('b'), { other: undefined as unknown })];
    first.other = second;
    second.other = first;
    const inner = `[Error: b] ${JSON.stringify({ other: '[Circular]' })}`;
    const outer = `[Error: a] ${JSON.stringify({ other: inner })}`;
    failsWith(() => e2eExpect({ first }).toEqual({}), `expected ${JSON.stringify({ first: outer })} to equal {}`);
  });

  it('does not call a getter, falls back for a looped property, and keeps the message on one line', () => {
    const error = Object.defineProperty(new Error('fail'), 'body', {
      enumerable: true,
      get: (): never => {
        throw new Error('body is unavailable');
      },
    });
    failsWith(() => e2eExpect<unknown>(error).toBeUndefined(), 'expected [Error: fail] {"body":"[Getter]"} to be undefined');
    const looped: { self?: unknown } = {};
    looped.self = looped;
    failsWith(() => e2eExpect<unknown>(Object.assign(new Error('fail'), { looped })).toBeUndefined(), 'expected [Error: fail] [object Object] to be undefined');
    failsWith(() => e2eExpect<unknown>(new Error('first\r\nsecond')).toBeUndefined(), 'expected [Error: first\\r\\nsecond] to be undefined');
  });

  it('reads an error of another realm as an error', () => {
    const foreign: unknown = runInNewContext('new TypeError("boom")');
    failsWith(() => e2eExpect(foreign).toBe(1), 'expected [TypeError: boom] to be 1');
    failsWith(() => e2eExpect({ foreign }).toStrictEqual({}), 'expected { foreign: [TypeError: boom] } to strictly equal {}');
  });
});

describe('toContainEqual', () => {
  it('finds an item by toEqual rules, stopping at the first match', () => {
    e2eExpect(new Set([{ sku: 'a' }])).toContainEqual({ sku: 'a' });
    e2eExpect([{ sku: 'a', qty: 2 }]).toContainEqual(e2eExpect.objectContaining({ sku: 'a' }));
    const buffer = new Uint8Array([1, 2]).buffer;
    const other = new Uint8Array([1, 3]).buffer;
    e2eExpect([buffer, { sku: 'b' }]).toContainEqual(new Uint8Array([1, 2]).buffer);
    e2eExpect(new Set([buffer])).not.toContainEqual(other);
    e2eExpect([new DataView(buffer)]).toContainEqual(new DataView(new Uint8Array([1, 2]).buffer));
    e2eExpect([new DataView(buffer)]).not.toContainEqual(new DataView(other));
    e2eExpect([buffer]).toContain(new Uint8Array([1, 2]).buffer);
    e2eExpect([buffer]).not.toContain(other);
    failsWith(() => e2eExpect([buffer]).toContainEqual(other), 'expected [{}] to contain an item equal to {}');
    function* forever(): Generator<{ sku: string }> {
      yield { sku: 'a' };
      for (;;) yield { sku: 'b' };
    }
    e2eExpect(forever()).toContainEqual({ sku: 'a' });
    failsWith(() => e2eExpect([{ sku: 'a' }]).toContainEqual({ sku: 'c' }), 'expected [{"sku":"a"}] to contain an item equal to {"sku":"c"}');
    failsWith(() => e2eExpect([{ sku: 'a' }]).not.toContainEqual({ sku: 'a' }), 'expected [{"sku":"a"}] not to contain an item equal to {"sku":"a"}');
  });

  it('refuses a value that is not a collection, negated too', () => {
    failsWith(() => e2eExpect('abc').toContainEqual('a'), 'toContainEqual requires a collection, got "abc"');
    failsWith(() => e2eExpect(1).not.toContainEqual(1), 'toContainEqual requires a collection, got 1');
  });
});

describe('toBeInstanceOf', () => {
  it('checks instanceof, subclasses included', () => {
    e2eExpect(new PaymentError('x')).toBeInstanceOf(Error);
    e2eExpect(1).not.toBeInstanceOf(Number);
    failsWith(() => e2eExpect(new Order(1)).toBeInstanceOf(Error), 'expected Order { id: 1 } to be an instance of Error');
    failsWith(() => e2eExpect(new Order(1)).not.toBeInstanceOf(Order), 'expected Order { id: 1 } not to be an instance of Order');
  });

  it('asks a class with its own Symbol.hasInstance about the value only', () => {
    class OrderLike {
      readonly kind = 'order';

      static [Symbol.hasInstance](value: { kind: string }): boolean {
        return value.kind.toLowerCase() === 'order';
      }
    }
    e2eExpect({ kind: 'Order' }).toBeInstanceOf(OrderLike);
    e2eExpect({ kind: 'Refund' }).not.toBeInstanceOf(OrderLike);
    e2eExpect(() => {
      throw { kind: 'Order' };
    }).toThrow(OrderLike);
  });

  it('refuses an argument that is not a class', () => {
    refusedWith(() => e2eExpect(1).toBeInstanceOf((() => 1) as never), 'toBeInstanceOf takes a class, got [Function anonymous]');
    vexpect(thrownBy(() => e2eExpect(1).toBeInstanceOf('Order' as never)).code).toBe('INVALID_ARGUMENT');
  });
});

describe('toThrow', () => {
  it('calls the function once and passes when it throws anything, failing when it returns', () => {
    let calls = 0;
    e2eExpect(() => {
      calls += 1;
      throw 'a string';
    }).toThrow();
    vexpect(calls).toBe(1);
    e2eExpect(() => 1).not.toThrow();
    failsWith(() => e2eExpect(() => 1).toThrow(), 'expected the function to throw, but it did not throw');
    failsWith(() => e2eExpect(declined).not.toThrow(), 'expected the function not to throw, but it threw [PaymentError: card declined]');
  });

  it('a string is a substring of the message', () => {
    e2eExpect(declined).toThrow('declined');
    e2eExpect(() => {
      throw 'plain text';
    }).toThrow('plain');
    failsWith(
      () => e2eExpect(declined).toThrow('expired'),
      'expected the function to throw an error with a message containing "expired", but it threw [PaymentError: card declined]',
    );
    failsWith(
      () => e2eExpect(declined).not.toThrow('card'),
      'expected the function not to throw an error with a message containing "card", but it threw [PaymentError: card declined]',
    );
  });

  it('a RegExp, of this realm or another, tests the message the same way on every call', () => {
    const global = /declined/g;
    e2eExpect(declined).toThrow(global);
    e2eExpect(declined).toThrow(global);
    e2eExpect(declined).not.toThrow(/declined/y);
    e2eExpect(declined).toThrow(runInNewContext('/declined/') as RegExp);
    failsWith(
      () => e2eExpect(declined).toThrow(/expired/i),
      'expected the function to throw an error with a message matching /expired/i, but it threw [PaymentError: card declined]',
    );
  });

  it('a class is an instanceof check', () => {
    e2eExpect(declined).toThrow(Error);
    failsWith(
      () => e2eExpect(declined).toThrow(TypeError),
      'expected the function to throw an instance of TypeError, but it threw [PaymentError: card declined]',
    );
  });

  it('an error compares its message and its cause chain, not its class', () => {
    e2eExpect(declined).toThrow(new Error('card declined'));
    const withCause = (): never => {
      throw new Error('checkout failed', { cause: new Error('card declined') });
    };
    e2eExpect(withCause).toThrow(new Error('checkout failed', { cause: new Error('card declined') }));
    e2eExpect(withCause).not.toThrow(new Error('checkout failed', { cause: new Error('timeout') }));
    e2eExpect(withCause).not.toThrow(new Error('checkout failed'));
    failsWith(
      () => e2eExpect(declined).toThrow(new Error('card')),
      'expected the function to throw an error with the message "card", but it threw [PaymentError: card declined]',
    );
  });

  it('a cause that is not an error compares by toEqual rules, null is no cause, and a loop ends', () => {
    const throwing = (cause: unknown) => (): never => {
      throw new Error('o', { cause });
    };
    e2eExpect(throwing(401)).not.toThrow(new Error('o', { cause: '401' }));
    e2eExpect(throwing({ message: 'declined', status: 401 })).not.toThrow(new Error('o', { cause: { message: 'declined', status: 503 } }));
    e2eExpect(throwing(new Uint8Array([1, 2]).buffer)).toThrow(new Error('o', { cause: new Uint8Array([1, 2]).buffer }));
    e2eExpect(throwing(new Uint8Array([1, 2]).buffer)).not.toThrow(new Error('o', { cause: new Uint8Array([1, 3]).buffer }));
    e2eExpect(throwing(null)).toThrow(new Error('o'));
    e2eExpect(throwing(undefined)).toThrow(new Error('o', { cause: null }));
    e2eExpect(() => {
      throw 'o';
    }).toThrow(new Error('o'));
    const looped = (): Error => {
      const error = new Error('o');
      error.cause = error;
      return error;
    };
    e2eExpect(throwing(looped())).toThrow(new Error('o', { cause: looped() }));
    e2eExpect(throwing(new Error('o'))).not.toThrow(new Error('o', { cause: looped() }));
  });

  it('a failure on the cause alone shows both causes', () => {
    const refused = (): never => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
    };
    failsWith(
      () => e2eExpect(refused).toThrow(new TypeError('fetch failed')),
      'expected the function to throw an error with the message "fetch failed", but it threw [TypeError: fetch failed] {"cause":"[Error: connect ECONNREFUSED]"}',
    );
    failsWith(
      () => e2eExpect(refused).toThrow(new TypeError('fetch failed', { cause: new Error('timeout') })),
      'expected the function to throw an error with the message "fetch failed" and the cause [Error: timeout], but it threw [TypeError: fetch failed] {"cause":"[Error: connect ECONNREFUSED]"}',
    );
  });

  it('an asymmetric matcher is asked about the thrown value, collection entries included', async () => {
    const invalid = Object.assign(new Error('invalid form'), { fields: new Set(['email']), codes: new Map([['email', 'required']]) });
    const submit = (): never => {
      throw invalid;
    };
    e2eExpect(submit).toThrow(e2eExpect.objectContaining({ fields: new Set(['email']) }));
    e2eExpect(submit).not.toThrow(e2eExpect.objectContaining({ fields: new Set(['name']) }));
    await e2eExpect(Promise.reject(invalid)).rejects.not.toThrow(e2eExpect.objectContaining({ codes: new Map([['email', 'invalid']]) }));
    const coded = (): never => {
      throw Object.assign(new Error('no'), { code: 'E_DECLINED' });
    };
    e2eExpect(coded).toThrow(e2eExpect.objectContaining({ code: 'E_DECLINED' }));
    const withBuffer = (): never => {
      throw { bytes: new Uint8Array([1, 2]).buffer };
    };
    e2eExpect(withBuffer).toThrow(e2eExpect.objectContaining({ bytes: new Uint8Array([1, 2]).buffer }));
    e2eExpect(withBuffer).not.toThrow(e2eExpect.objectContaining({ bytes: new Uint8Array([1, 3]).buffer }));
    failsWith(
      () => e2eExpect(coded).toThrow(e2eExpect.objectContaining({ code: 'E_OTHER' })),
      'expected the function to throw a value matching ObjectContaining {"code":"E_OTHER"}, but it threw [Error: no] {"code":"E_DECLINED"}',
    );
  });

  it('lets test.skip() inside the function skip the test', async () => {
    const skip = { [Symbol.for('e2e.runtimeSkip.v1')]: true, reason: 'feature unavailable', cause: 'explicit' };
    const skipping = (): never => {
      throw skip;
    };
    vexpect(() => e2eExpect(skipping).toThrow()).toThrow(vexpect.objectContaining({ reason: 'feature unavailable' }));
    vexpect(() => e2eExpect(skipping).not.toThrow()).toThrow(vexpect.objectContaining({ reason: 'feature unavailable' }));
    await vexpect(e2eExpect(Promise.reject(skip)).rejects.toThrow()).rejects.toBe(skip);
    await vexpect(e2eExpect(Promise.reject<number>(skip)).resolves.toBe(1)).rejects.toBe(skip);
  });

  it('points an async function at rejects, and leaves no unhandled rejection behind, negated too', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      failsWith(
        () => e2eExpect(async () => declined()).toThrow(),
        'expected the function to throw, but it returned a promise; for an async function use `await expect(promise).rejects.toThrow()`',
      );
      e2eExpect(async () => declined()).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 5));
      vexpect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  });

  it('refuses a value that is not a function, and an expectation of no known kind before the call', () => {
    failsWith(() => e2eExpect(1).toThrow(), 'toThrow requires a function, got 1');
    failsWith(() => e2eExpect(new Error('x')).not.toThrow(), 'toThrow requires a function, got [Error: x]');
    refusedWith(() => e2eExpect(declined).toThrow(1 as never), 'toThrow takes a string, a RegExp, an error class, an error, or an asymmetric matcher, got 1');
    const arrow = (): void => undefined;
    refusedWith(() => e2eExpect(() => 1).not.toThrow(arrow as never), 'toThrow takes a class, got [Function arrow]');
  });
});

describe('expect.closeTo', () => {
  it('stands in for a number inside the structural matchers', () => {
    e2eExpect({ total: 0.1 + 0.2 }).toEqual({ total: e2eExpect.closeTo(0.3) });
    e2eExpect({ total: 0.1 + 0.2 }).toStrictEqual({ total: e2eExpect.closeTo(0.3, 10) });
    e2eExpect({ total: 0.31 }).toMatchObject({ total: e2eExpect.closeTo(0.3, 1) });
    e2eExpect({ total: 0.31 }).not.toEqual({ total: e2eExpect.closeTo(0.3) });
    e2eExpect({ total: '0.3' }).not.toEqual({ total: e2eExpect.closeTo(0.3) });
  });

  it('refuses a sample that is not a number and digits that are not a count', () => {
    refusedWith(() => e2eExpect.closeTo('1' as never), 'expect.closeTo takes a number, got 1');
    refusedWith(() => e2eExpect.closeTo(1, -1), 'expect.closeTo digits must be a non-negative integer, got -1');
  });
});

describe('resolves', () => {
  it('runs a value matcher on what the promise resolves with, and returns toMatchSchema output', async () => {
    await e2eExpect(Promise.resolve({ a: [1] })).resolves.toEqual({ a: [1] });
    await rejectsWith(e2eExpect(Promise.resolve(1)).resolves.toBe(2), 'expected 1 to be 2');
    const output = await e2eExpect(Promise.resolve({ id: '7' })).resolves.toMatchSchema(z.object({ id: z.coerce.number() }));
    vexpect(output).toEqual({ id: 7 });
  });

  it('negates the matcher, before or after resolves, never the settling', async () => {
    await e2eExpect(Promise.resolve(1)).resolves.not.toBe(2);
    await e2eExpect(Promise.resolve(1)).not.resolves.toBe(2);
    await rejectsWith(e2eExpect(Promise.resolve(1)).resolves.not.toBe(1), 'expected 1 not to be 1');
    await rejectsWith(e2eExpect(Promise.resolve(1)).not.resolves.toBe(1), 'expected 1 not to be 1');
    await e2eExpect(Promise.resolve(1)).resolves.not.not.toBe(1);
    await rejectsWith(
      e2eExpect(Promise.reject<number>(new Error('boom'))).resolves.not.toBe(1),
      'expected the promise to resolve, but it rejected with [Error: boom]',
    );
  });

  it('fails on a rejection, at the line of the call and not where the rejection was made', async () => {
    const rejected = Promise.reject<number>(new Error('boom'));
    const callLine = Number(new Error().stack?.split('\n')[1]?.match(/:(\d+):\d+\)?$/)?.[1]) + 1;
    const error = await e2eExpect(rejected, 'the order').resolves.toBe(1).then(() => vexpect.fail('expected a failure'), (cause: TestError) => cause);
    vexpect(error.code).toBe('ASSERTION_FAILED');
    vexpect(error.message).toBe('the order: expected the promise to resolve, but it rejected with [Error: boom]');
    vexpect(error.cause).toBeUndefined();
    vexpect(serializeError(error, { projectRoot: import.meta.dirname }).source).toMatchObject({ file: 'expect-unit-matchers.test.ts', line: callLine });
  });

  it('does not read then once its phase has ended, and leaves no unhandled rejection', async () => {
    const scope = new PollScope('the test body');
    scope.close();
    let reads = 0;
    const lazy = {
      // oxlint-disable-next-line unicorn/no-thenable -- a thenable that is not a Promise is the case under test
      get then(): unknown {
        reads += 1;
        return (resolve: (value: number) => void) => resolve(1);
      },
    };
    const late = runInPollScope(scope, () => e2eExpect(lazy).resolves.toBe(1 as never));
    vexpect(await late.then(() => undefined, (cause: unknown) => cause)).toMatchObject({ code: 'CANCELLED' });
    vexpect(reads).toBe(0);
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      const cut = runInPollScope(scope, () => e2eExpect(Promise.reject(new Error('late'))).rejects.toThrow());
      vexpect(await cut.then(() => undefined, (cause: unknown) => cause)).toMatchObject({ code: 'CANCELLED' });
      await new Promise((resolve) => setTimeout(resolve, 5));
      vexpect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  });

  it('does not run the matcher when its phase is cut just after the promise settled', async () => {
    for (let ticks = 0; ticks < 8; ticks += 1) {
      const { cut, end } = liveAttempt();
      try {
        let calledAfterCut = false;
        const pending = e2eExpect(Promise.resolve(() => void (calledAfterCut = cut.signal.aborted))).resolves.toThrow();
        for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
        cut.abort();
        await pending.catch(() => undefined);
        vexpect(calledAfterCut).toBe(false);
      } finally {
        end.abort();
      }
    }
  });

  it('ends with the phase budget, and does not run the matcher on a promise that settles after', async () => {
    const { cut, end } = liveAttempt();
    try {
      let settle: (value: () => void) => void = () => undefined;
      let called = false;
      const pending = e2eExpect(new Promise<() => void>((resolve) => (settle = resolve))).resolves.toThrow();
      cut.abort();
      settle(() => void (called = true));
      vexpect(await pending.then(() => undefined, (cause: unknown) => cause)).toMatchObject({ code: 'CANCELLED' });
      vexpect(called).toBe(false);
    } finally {
      end.abort();
    }
  });

  it('toThrow takes an error the promise resolved with, as in Jest, and calls a function', async () => {
    await e2eExpect(Promise.resolve(new PaymentError('card declined'))).resolves.toThrow('declined');
    await e2eExpect(Promise.resolve(runInNewContext('new Error("boom")') as unknown)).resolves.toThrow('boom');
    await e2eExpect(Promise.resolve(declined)).resolves.toThrow(PaymentError);
    await rejectsWith(e2eExpect(Promise.resolve(() => 1)).resolves.toThrow(), 'expected the function to throw, but it did not throw');
  });

  it('toThrow reads any other resolved value as nothing thrown, as in Jest', async () => {
    await e2eExpect(Promise.resolve(5)).resolves.not.toThrow();
    await rejectsWith(e2eExpect(Promise.resolve(5)).resolves.toThrow(), 'expected the promise to resolve with an error, but it resolved with 5');
    await rejectsWith(
      e2eExpect(Promise.resolve(new Error('x'))).resolves.toThrow('y'),
      'expected the promise to resolve with an error with a message containing "y", but it resolved with [Error: x]',
    );
    await rejectsWith(
      e2eExpect(Promise.resolve(new Error('x'))).resolves.not.toThrow(),
      'expected the promise not to resolve with an error, but it resolved with [Error: x]',
    );
  });

  it('takes a thenable, and refuses anything else as a rejected promise', async () => {
    // oxlint-disable-next-line unicorn/no-thenable -- a thenable that is not a Promise is the case under test
    const thenable = { then: (done: (value: number) => void) => done(3) };
    await e2eExpect(thenable).resolves.toBe(3 as never);
    const error = await rejectionOf(e2eExpect(1).resolves.toBe(1));
    vexpect(error.code).toBe('INVALID_ARGUMENT');
    vexpect(error.message).toBe('expect(...).resolves requires a promise, got 1');
  });
});

describe('rejects', () => {
  it('runs a value matcher on the rejection, a promise rejection included', async () => {
    await e2eExpect(Promise.reject(new PaymentError('card declined'))).rejects.toMatchObject({ message: 'card declined' });
    await e2eExpect(Promise.reject('no')).not.rejects.toBe('yes');
    await rejectsWith(e2eExpect(Promise.reject('no')).rejects.toBe('yes'), 'expected "no" to be "yes"');
    const reason = Promise.resolve(42);
    await e2eExpect(Promise.reject(reason)).rejects.toBe(reason);
  });

  it('toThrow checks the rejection without calling it', async () => {
    const rejected = (): Promise<never> => Promise.reject(new PaymentError('card declined'));
    await e2eExpect(rejected()).rejects.toThrow(PaymentError);
    await e2eExpect(rejected()).rejects.toThrow(new Error('card declined'));
    await e2eExpect(Promise.reject('plain text')).rejects.toThrow('plain');
    await rejectsWith(
      e2eExpect(rejected()).rejects.toThrow('expired'),
      'expected the promise to reject with an error with a message containing "expired", but it rejected with [PaymentError: card declined]',
    );
    await rejectsWith(
      e2eExpect(rejected()).rejects.not.toThrow(),
      'expected the promise not to reject, but it rejected with [PaymentError: card declined]',
    );
  });

  it('fails on a promise that resolves, negated too', async () => {
    await rejectsWith(e2eExpect(Promise.resolve(1)).rejects.toThrow(), 'expected the promise to reject, but it resolved with 1');
    await rejectsWith(
      e2eExpect(Promise.resolve(1), 'the charge').rejects.not.toBe(2),
      'the charge: expected the promise to reject, but it resolved with 1',
    );
  });
});

describe('resolves and rejects inside a test', () => {
  it('fails the phase that returned without awaiting, at the line of the call, and cancels it', async () => {
    const scope = new PollScope('the test body');
    const never = new Promise<number>(() => undefined);
    const pending = runInPollScope(scope, () => e2eExpect(never).resolves.toBe(1));
    const error = scope.close();
    vexpect(error?.code).toBe('STEP_NOT_AWAITED');
    vexpect(error?.message).toBe(
      'the test body returned before expect(...).resolves.toBe(...) finished; put `await` in front of every expect.poll, resolves, rejects, toPass, and toPassVideoReview matcher',
    );
    vexpect(error?.stack).toContain('expect-unit-matchers.test.ts');
    vexpect(await pending.then(() => undefined, (cause: unknown) => cause)).toMatchObject({ code: 'CANCELLED' });
  });

  it('ends with the poll read that started it, so a caught poll timeout leaves nothing unawaited', async () => {
    const scope = new PollScope('the test body');
    const never = new Promise<number>(() => undefined);
    const polled = runInPollScope(scope, () => e2eExpect.poll(() => e2eExpect(never).resolves.toBe(1), { timeout: 30 }).toBeUndefined());
    vexpect((await rejectionOf(polled)).code).toBe('ASSERTION_FAILED');
    const passed = runInPollScope(scope, () => e2eExpect(async () => e2eExpect(never).rejects.toThrow()).toPass({ timeout: 30 }));
    vexpect((await rejectionOf(passed)).code).toBe('ASSERTION_FAILED');
    await new Promise((resolve) => setTimeout(resolve, 5));
    vexpect(scope.close()).toBeUndefined();
  });

  it('expect.soft keeps a promised failure and resolves', async () => {
    const soft = new SoftFailures();
    const { end } = liveAttempt(soft);
    try {
      await e2eExpect.soft(Promise.resolve(1)).resolves.toBe(2);
      await e2eExpect.soft(Promise.resolve(1)).resolves.not.toBe(1);
      await e2eExpect.soft(Promise.resolve(1)).rejects.toThrow();
      await e2eExpect.soft(Promise.resolve(1)).resolves.toBe(1);
      vexpect(await e2eExpect.soft(Promise.resolve('x')).resolves.toMatchSchema(z.number())).toBeUndefined();
      vexpect(soft.close(String)?.message.split('\n').slice(0, 4)).toEqual([
        '4 soft assertions failed',
        '1. expected 1 to be 2',
        '2. expected 1 not to be 1',
        '3. expected the promise to reject, but it resolved with 1',
      ]);
    } finally {
      end.abort();
    }
  });
});

it('names the import when toPassVideoReview is called without opting in', async () => {
  const pending = e2eExpect({ videos: [], start: 0 }).toPassVideoReview({} as never);
  await vexpect(pending).rejects.toMatchObject({
    code: 'UNSUPPORTED_CAPABILITY',
    message: vexpect.stringContaining("import 'e2e/experimental/video-review'"),
  });
});
