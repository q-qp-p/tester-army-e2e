import { runInNewContext } from 'node:vm';
import { describe, expect as vexpect, it } from 'vitest';
import { z } from 'zod';
import { publishAttempt } from '@e2e-dev/core/lib/expect/attempt';
import { PollScope, runInPollScope } from '@e2e-dev/core/lib/expect/poll-scope';
import { SoftFailures } from '@e2e-dev/core/lib/expect/soft';
import { serializeError, TestError } from '@e2e-dev/core/lib/internal/errors';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { expect as e2eExpect } from '../../src/expect/index.ts';

function thrownBy(run: () => unknown): TestError {
  try {
    run();
  } catch (error) {
    vexpect(error).toBeInstanceOf(TestError);
    return error as TestError;
  }
  return vexpect.fail('expected the matcher to throw');
}

function failsWith(run: () => unknown, message: string): void {
  const error = thrownBy(run);
  vexpect(error.code).toBe('ASSERTION_FAILED');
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

class Order {
  constructor(readonly id: number) {}
}

class PaymentError extends Error {}

function declined(): never {
  throw new PaymentError('card declined');
}

describe('toStrictEqual', () => {
  it('passes on the same structure and class', () => {
    e2eExpect({ a: [1, { b: 2 }] }).toStrictEqual({ a: [1, { b: 2 }] });
    e2eExpect(new Order(1)).toStrictEqual(new Order(1));
    e2eExpect({ id: 1 }).toStrictEqual({ id: e2eExpect.any(Number) });
    e2eExpect({ id: 1 }).not.toStrictEqual({ id: 2 });
  });

  it('tells an undefined property from a missing one, where toEqual does not', () => {
    e2eExpect({ a: 1, b: undefined }).toEqual({ a: 1 });
    failsWith(
      () => e2eExpect({ a: 1, b: undefined }).toStrictEqual({ a: 1 }),
      'expected { a: 1, b: undefined } to strictly equal { a: 1 }',
    );
    e2eExpect({ a: 1, b: undefined }).not.toStrictEqual({ a: 1 });
  });

  it('tells an array hole from undefined, where toEqual does not', () => {
    const sparse: unknown[] = [];
    sparse[1] = 1;
    e2eExpect(sparse).toEqual([undefined, 1]);
    failsWith(() => e2eExpect(sparse).toStrictEqual([undefined, 1]), 'expected [ <1 empty item>, 1 ] to strictly equal [ undefined, 1 ]');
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

  it('compares class types, where toEqual does not', () => {
    e2eExpect(new Order(1)).toEqual({ id: 1 });
    failsWith(() => e2eExpect(new Order(1)).toStrictEqual({ id: 1 }), 'expected Order { id: 1 } to strictly equal { id: 1 }');
    failsWith(() => e2eExpect({ id: 1 }).not.toStrictEqual({ id: 1 }), 'expected { id: 1 } not to strictly equal { id: 1 }');
  });
});

describe('a strict failure message', () => {
  it('prints a long string whole, so the runner can redact a secret in it', () => {
    const token = 'k'.repeat(400);
    failsWith(() => e2eExpect({ token }).toStrictEqual({ token: 'x' }), `expected { token: '${token}' } to strictly equal { token: 'x' }`);
    failsWith(() => e2eExpect(token).toBeInstanceOf(Order), `expected '${token}' to be an instance of Order`);
  });

  it('prints an error without its stack, at any depth', () => {
    failsWith(() => e2eExpect(new TypeError('boom')).toBeInstanceOf(PaymentError), 'expected [TypeError: boom] to be an instance of PaymentError');
    const holder = Object.assign(new Order(1), { failures: new Map([['a', [new TypeError('boom')]]]) });
    failsWith(
      () => e2eExpect(holder).toStrictEqual({}),
      "expected Order { id: 1, failures: Map(1) { 'a' => [ [TypeError: boom] ] } } to strictly equal {}",
    );
  });

  it('keeps a symbol key beside an asymmetric matcher, and does not call a getter', () => {
    const key = Symbol('key');
    // Node 22 prints a symbol key in brackets, later versions without.
    vexpect(thrownBy(() => e2eExpect({ a: 1, [key]: 1 }).toStrictEqual({ a: e2eExpect.any(Number), [key]: 2 })).message).toMatch(
      /^expected \{ a: 1, \[?Symbol\(key\)\]?: 1 \} to strictly equal \{ a: Any<Number>, \[?Symbol\(key\)\]?: 2 \}$/,
    );
    const lazy = {
      get body(): never {
        throw new Error('body is unavailable');
      },
    };
    failsWith(() => e2eExpect(lazy).toBeInstanceOf(Order), 'expected { body: [Getter] } to be an instance of Order');
  });

  it('does not call an iterator a Map or a Set overrides', () => {
    const boom = (): never => {
      throw new Error('iterator boom');
    };
    const map = Object.defineProperty(new Map([['a', 1]]), Symbol.iterator, { value: boom });
    const set = Object.defineProperty(new Set([1]), Symbol.iterator, { value: boom });
    failsWith(() => e2eExpect(map).toBeInstanceOf(Order), "expected Map(1) { 'a' => 1 } to be an instance of Order");
    failsWith(() => e2eExpect(set).toBeInstanceOf(Order), 'expected Set(1) { 1 } to be an instance of Order');
  });

  it('prints a Map subclass, and a Map or a Set of another realm, like its own, errors without stacks', () => {
    class Registry extends Map<string, unknown> {}
    const registry = new Registry([['a', new TypeError('boom')]]);
    failsWith(() => e2eExpect(registry).toBeInstanceOf(Order), "expected Registry(1) [Map] { 'a' => [TypeError: boom] } to be an instance of Order");
    const foreign = runInNewContext('new Set([1])') as Set<unknown>;
    foreign.add(e2eExpect.any(Number));
    vexpect(thrownBy(() => e2eExpect(foreign).toBeInstanceOf(Order)).message).toContain('{ 1, Any<Number> }');
    const foreignMap = runInNewContext('new Map()') as Map<string, unknown>;
    foreignMap.set('a', new TypeError('boom'));
    vexpect(thrownBy(() => e2eExpect(foreignMap).toBeInstanceOf(Order)).message).toContain("{ 'a' => [TypeError: boom] }");
  });

  it('keeps the assertion when a Symbol.toStringTag getter throws', () => {
    const tagged = {
      id: 1,
      get [Symbol.toStringTag](): string {
        throw new Error('tag boom');
      },
    };
    vexpect(thrownBy(() => e2eExpect(tagged).toBeInstanceOf(Order)).code).toBe('ASSERTION_FAILED');
  });

  it('prints a value that holds itself', () => {
    const order: { id: number; self?: unknown } = { id: 1 };
    order.self = order;
    failsWith(() => e2eExpect(order).toBeInstanceOf(Order), 'expected <ref *1> { id: 1, self: [Circular *1] } to be an instance of Order');
  });
});

describe('an error in a failure message', () => {
  it('ends at an error that holds itself', () => {
    const own = Object.assign(new Error('fail'), { self: undefined as unknown });
    own.self = own;
    failsWith(() => e2eExpect<unknown>(own).toBe(1), 'expected [Error: fail] {"self":"[Circular]"} to be 1');
    const nested = Object.assign(new Error('fail'), { context: { errors: [] as unknown[] } });
    nested.context.errors.push(nested);
    failsWith(() => e2eExpect<unknown>(nested).toBe(1), 'expected [Error: fail] {"context":{"errors":["[Circular]"]}} to be 1');
    const [first, second] = [Object.assign(new Error('a'), { other: undefined as unknown }), Object.assign(new Error('b'), { other: undefined as unknown })];
    first.other = second;
    second.other = first;
    const inner = `[Error: b] ${JSON.stringify({ other: '[Circular]' })}`;
    const outer = `[Error: a] ${JSON.stringify({ other: inner })}`;
    failsWith(() => e2eExpect({ first }).toEqual({}), `expected ${JSON.stringify({ first: outer })} to equal {}`);
  });

  it('does not call a getter of the error', () => {
    const error = Object.defineProperty(new Error('fail'), 'body', {
      enumerable: true,
      get: (): never => {
        throw new Error('body is unavailable');
      },
    });
    failsWith(() => e2eExpect<unknown>(error).toBeUndefined(), 'expected [Error: fail] {"body":"[Getter]"} to be undefined');
  });

  it('does not call a getter of its class either: message, name, or constructor', () => {
    const boom = (): never => {
      throw new Error('getter boom');
    };
    class Weird extends Error {
      override get message(): string {
        return boom();
      }
    }
    failsWith(() => e2eExpect<unknown>(new Weird()).toBeUndefined(), 'expected [Weird: [Getter]] to be undefined');
    class Unnamed extends Error {
      static override get name(): string {
        return boom();
      }
      override get name(): string {
        return boom();
      }
    }
    failsWith(() => e2eExpect<unknown>(new Unnamed('fail')).toBeUndefined(), 'expected [Error: fail] to be undefined');
    const detached = Object.defineProperty(new Error('fail'), 'constructor', { get: boom });
    failsWith(() => e2eExpect<unknown>(detached).toBeUndefined(), 'expected [Error: fail] to be undefined');
  });

  it('keeps an own property named __proto__', () => {
    const error = Object.defineProperty(new Error('fail'), '__proto__', { value: 1, enumerable: true });
    failsWith(() => e2eExpect<unknown>(error).toBe(1), 'expected [Error: fail] {"__proto__":1} to be 1');
  });

  it('prints a value JSON cannot write, and a message on one line', () => {
    failsWith(() => e2eExpect<unknown>(new Error('outer', { cause: 1n })).toBeUndefined(), 'expected [Error: outer] {"cause":"1n"} to be undefined');
    const looped: { self?: unknown } = {};
    looped.self = looped;
    failsWith(() => e2eExpect<unknown>(Object.assign(new Error('fail'), { looped })).toBeUndefined(), 'expected [Error: fail] [object Object] to be undefined');
    failsWith(() => e2eExpect<unknown>(new Error('first\r\nsecond')).toBeUndefined(), 'expected [Error: first\\r\\nsecond] to be undefined');
  });

  it('prints the cause, which is not enumerable', () => {
    failsWith(
      () => e2eExpect<unknown>(new Error('outer', { cause: new TypeError('inner') })).toBe(1),
      'expected [Error: outer] {"cause":"[TypeError: inner]"} to be 1',
    );
  });

  it('reads an error of another realm as an error', () => {
    const foreign: unknown = runInNewContext('new TypeError("boom")');
    vexpect(foreign instanceof Error).toBe(false);
    failsWith(() => e2eExpect(foreign).toBe(1), 'expected [TypeError: boom] to be 1');
    failsWith(() => e2eExpect({ foreign }).toStrictEqual({}), 'expected { foreign: [TypeError: boom] } to strictly equal {}');
  });

  it('reads by its class and message, with the own properties equality compares', () => {
    const failed = (status: number): Error => Object.assign(new PaymentError('failed'), { status });
    failsWith(
      () => e2eExpect(failed(404)).toEqual(failed(500)),
      'expected [PaymentError: failed] {"status":404} to equal [PaymentError: failed] {"status":500}',
    );
    failsWith(() => e2eExpect<unknown>(new TypeError('boom')).toBe(1), 'expected [TypeError: boom] to be 1');
    failsWith(() => e2eExpect({ error: new RangeError('') }).toEqual({}), 'expected {"error":"[RangeError]"} to equal {}');
  });
});

describe('toContainEqual', () => {
  it('finds an item by toEqual rules in an array or a Set', () => {
    e2eExpect([{ sku: 'a' }, { sku: 'b' }]).toContainEqual({ sku: 'b' });
    e2eExpect(new Set([{ sku: 'a' }])).toContainEqual({ sku: 'a' });
    e2eExpect([{ sku: 'a', qty: 2 }]).toContainEqual(e2eExpect.objectContaining({ sku: 'a' }));
    e2eExpect([{ sku: 'a' }]).not.toContainEqual({ sku: 'c' });
  });

  it('fails with the collection and the item', () => {
    failsWith(() => e2eExpect([{ sku: 'a' }]).toContainEqual({ sku: 'c' }), 'expected [{"sku":"a"}] to contain an item equal to {"sku":"c"}');
    failsWith(
      () => e2eExpect([{ sku: 'a' }]).not.toContainEqual({ sku: 'a' }),
      'expected [{"sku":"a"}] not to contain an item equal to {"sku":"a"}',
    );
  });

  it('stops at the first match, and refuses an iterator that is not callable', () => {
    function* forever(): Generator<{ sku: string }> {
      yield { sku: 'a' };
      for (;;) yield { sku: 'b' };
    }
    e2eExpect(forever()).toContainEqual({ sku: 'a' });
    e2eExpect(forever()).toContain({ sku: 'a' });
    failsWith(() => e2eExpect({ [Symbol.iterator]: 1 }).toContainEqual(1), 'toContainEqual requires a collection, got {}');
    let reads = 0;
    const once = {
      get [Symbol.iterator](): unknown {
        reads += 1;
        return reads === 1 ? () => [1][Symbol.iterator]() : undefined;
      },
    };
    e2eExpect(once).toContainEqual(1);
    vexpect(reads).toBe(1);
  });

  it('refuses a value that is not a collection, negated too', () => {
    failsWith(() => e2eExpect('abc').toContainEqual('a'), 'toContainEqual requires a collection, got "abc"');
    failsWith(() => e2eExpect(1).not.toContainEqual(1), 'toContainEqual requires a collection, got 1');
  });
});

describe('toBeInstanceOf', () => {
  it('checks instanceof, subclasses included', () => {
    e2eExpect(new PaymentError('x')).toBeInstanceOf(PaymentError);
    e2eExpect(new PaymentError('x')).toBeInstanceOf(Error);
    e2eExpect(new Order(1)).not.toBeInstanceOf(Error);
    e2eExpect(1).not.toBeInstanceOf(Number);
  });

  it('fails with the value and the class name', () => {
    failsWith(() => e2eExpect(new Order(1)).toBeInstanceOf(Error), 'expected Order { id: 1 } to be an instance of Error');
    failsWith(() => e2eExpect(new Order(1)).not.toBeInstanceOf(Order), 'expected Order { id: 1 } not to be an instance of Order');
    failsWith(() => e2eExpect(null).toBeInstanceOf(Order), 'expected null to be an instance of Order');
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

  it('refuses a function whose Symbol.hasInstance is not callable', () => {
    const broken = Object.defineProperty(function broken() {}, Symbol.hasInstance, { value: 1 });
    const error = thrownBy(() => e2eExpect(new Order(1)).toBeInstanceOf(broken as never));
    vexpect(error.code).toBe('INVALID_ARGUMENT');
    vexpect(thrownBy(() => e2eExpect(declined).toThrow(broken as never)).code).toBe('INVALID_ARGUMENT');
  });

  it('refuses an argument that is not a class', () => {
    const error = thrownBy(() => e2eExpect(1).toBeInstanceOf((() => 1) as never));
    vexpect(error.code).toBe('INVALID_ARGUMENT');
    vexpect(error.message).toBe('toBeInstanceOf takes a class, got [Function anonymous]');
    vexpect(thrownBy(() => e2eExpect(1).toBeInstanceOf('Order' as never)).code).toBe('INVALID_ARGUMENT');
  });
});

describe('toThrow', () => {
  it('passes when the function throws anything, and fails when it returns', () => {
    e2eExpect(declined).toThrow();
    e2eExpect(() => {
      throw 'a string';
    }).toThrow();
    e2eExpect(() => 1).not.toThrow();
    failsWith(() => e2eExpect(() => 1).toThrow(), 'expected the function to throw, but it did not throw');
    failsWith(() => e2eExpect(declined).not.toThrow(), 'expected the function not to throw, but it threw [PaymentError: card declined]');
  });

  it('a string is a substring of the message', () => {
    e2eExpect(declined).toThrow('declined');
    e2eExpect(declined).not.toThrow('expired');
    e2eExpect(() => {
      throw 'plain text';
    }).toThrow('plain');
    failsWith(
      () => e2eExpect(declined).toThrow('expired'),
      'expected the function to throw an error with a message containing "expired", but it threw [PaymentError: card declined]',
    );
    failsWith(
      () => e2eExpect(() => 1).toThrow('expired'),
      'expected the function to throw an error with a message containing "expired", but it did not throw',
    );
    failsWith(
      () => e2eExpect(declined).not.toThrow('card'),
      'expected the function not to throw an error with a message containing "card", but it threw [PaymentError: card declined]',
    );
  });

  it('a RegExp tests the message, the same way on every call', () => {
    const global = /declined/g;
    e2eExpect(declined).toThrow(global);
    e2eExpect(declined).toThrow(global);
    const sticky = /card/y;
    e2eExpect(declined).toThrow(sticky);
    e2eExpect(declined).toThrow(sticky);
    e2eExpect(declined).not.toThrow(/declined/y);
    e2eExpect(declined).not.toThrow(/^declined/);
    failsWith(
      () => e2eExpect(declined).toThrow(/expired/i),
      'expected the function to throw an error with a message matching /expired/i, but it threw [PaymentError: card declined]',
    );
  });

  it('a class is an instanceof check', () => {
    e2eExpect(declined).toThrow(PaymentError);
    e2eExpect(declined).toThrow(Error);
    e2eExpect(declined).not.toThrow(TypeError);
    failsWith(
      () => e2eExpect(declined).toThrow(TypeError),
      'expected the function to throw an instance of TypeError, but it threw [PaymentError: card declined]',
    );
  });

  it('an error compares its message and its cause chain, not its class', () => {
    e2eExpect(declined).toThrow(new Error('card declined'));
    e2eExpect(declined).not.toThrow(new Error('card'));
    const withCause = (): never => {
      throw new Error('checkout failed', { cause: new Error('card declined') });
    };
    e2eExpect(withCause).toThrow(new Error('checkout failed', { cause: new Error('card declined') }));
    e2eExpect(withCause).not.toThrow(new Error('checkout failed', { cause: new Error('timeout') }));
    e2eExpect(withCause).not.toThrow(new Error('checkout failed'));
    const withPlainCause = (): never => {
      throw new Error('checkout failed', { cause: { message: 'declined' } });
    };
    e2eExpect(withPlainCause).toThrow(new Error('checkout failed', { cause: { message: 'declined' } }));
    e2eExpect(withPlainCause).not.toThrow(new Error('checkout failed', { cause: { message: 'network' } }));
    failsWith(
      () => e2eExpect(declined).toThrow(new Error('card')),
      'expected the function to throw an error with the message "card", but it threw [PaymentError: card declined]',
    );
  });

  it('a cause that is not an error compares by toEqual rules, and null is no cause', () => {
    const throwing = (cause: unknown) => (): never => {
      throw new Error('o', { cause });
    };
    e2eExpect(throwing(401)).toThrow(new Error('o', { cause: 401 }));
    e2eExpect(throwing(401)).not.toThrow(new Error('o', { cause: '401' }));
    e2eExpect(throwing({ a: 1, b: 2 })).toThrow(new Error('o', { cause: { b: 2, a: 1 } }));
    e2eExpect(throwing({ a: 1 })).not.toThrow(new Error('o', { cause: { a: 2 } }));
    e2eExpect(throwing(null)).toThrow(new Error('o'));
    e2eExpect(throwing(undefined)).toThrow(new Error('o', { cause: null }));
    e2eExpect(() => {
      throw 'o';
    }).toThrow(new Error('o'));
    e2eExpect(() => {
      throw 'o';
    }).not.toThrow(new Error('o', { cause: 1 }));
    const looped = (): Error => {
      const error = new Error('o');
      error.cause = error;
      return error;
    };
    e2eExpect(() => {
      throw looped();
    }).toThrow(looped());
  });

  it('a cause that is a plain object with a message compares whole, and a loop is not a finite chain', () => {
    const throwing = (cause: unknown) => (): never => {
      throw new Error('o', { cause });
    };
    e2eExpect(throwing({ message: 'declined', status: 401 })).not.toThrow(new Error('o', { cause: { message: 'declined', status: 503 } }));
    e2eExpect(throwing({ message: 'declined', status: 401 })).toThrow(new Error('o', { cause: { status: 401, message: 'declined' } }));
    const looped = new Error('o');
    looped.cause = looped;
    e2eExpect(throwing(new Error('o'))).not.toThrow(looped);
  });

  it('takes a RegExp of another realm', () => {
    const foreign = runInNewContext('/declined/') as RegExp;
    vexpect(foreign instanceof RegExp).toBe(false);
    e2eExpect(declined).toThrow(foreign);
    failsWith(
      () => e2eExpect(declined).toThrow(runInNewContext('/expired/') as RegExp),
      'expected the function to throw an error with a message matching /expired/, but it threw [PaymentError: card declined]',
    );
  });

  it('refuses an argument that is no class before the call, so when nothing throws too', () => {
    const arrow = (): void => undefined;
    for (const run of [() => e2eExpect(() => 1).not.toThrow(arrow as never), () => e2eExpect(() => 1).toThrow(arrow as never)]) {
      const error = thrownBy(run);
      vexpect(error.code).toBe('INVALID_ARGUMENT');
      vexpect(error.message).toBe('toThrow takes a class, got [Function arrow]');
    }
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

  it('lets test.skip() inside the function skip the test', async () => {
    const skip = { [Symbol.for('e2e.runtimeSkip.v1')]: true, reason: 'feature unavailable' };
    const skipping = (): never => {
      throw skip;
    };
    vexpect(() => e2eExpect(skipping).toThrow()).toThrow(vexpect.objectContaining({ reason: 'feature unavailable' }));
    vexpect(() => e2eExpect(skipping).not.toThrow()).toThrow(vexpect.objectContaining({ reason: 'feature unavailable' }));
    await vexpect(e2eExpect(Promise.reject(skip)).rejects.toThrow()).rejects.toBe(skip);
    await vexpect(e2eExpect(Promise.reject<number>(skip)).resolves.toBe(1)).rejects.toBe(skip);
  });

  it('an asymmetric matcher is asked about the thrown value', () => {
    const coded = (): never => {
      throw Object.assign(new Error('no'), { code: 'E_DECLINED' });
    };
    e2eExpect(coded).toThrow(e2eExpect.objectContaining({ code: 'E_DECLINED' }));
    failsWith(
      () => e2eExpect(coded).toThrow(e2eExpect.objectContaining({ code: 'E_OTHER' })),
      'expected the function to throw a value matching ObjectContaining {"code":"E_OTHER"}, but it threw [Error: no] {"code":"E_DECLINED"}',
    );
  });

  it('calls the function once', () => {
    let calls = 0;
    e2eExpect(() => {
      calls += 1;
      throw new Error('x');
    }).toThrow('x');
    vexpect(calls).toBe(1);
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

  it('refuses a value that is not a function, and an expectation of no known kind', () => {
    failsWith(() => e2eExpect(1).toThrow(), 'toThrow requires a function, got 1');
    failsWith(() => e2eExpect(new Error('x')).not.toThrow(), 'toThrow requires a function, got [Error: x]');
    const error = thrownBy(() => e2eExpect(declined).toThrow(1 as never));
    vexpect(error.code).toBe('INVALID_ARGUMENT');
    vexpect(error.message).toBe('toThrow takes a string, a RegExp, an error class, an error, or an asymmetric matcher, got 1');
  });

  it('carries the caller message', () => {
    failsWith(() => e2eExpect(() => 1, 'the parser').toThrow(), 'the parser: expected the function to throw, but it did not throw');
  });
});

describe('expect.closeTo', () => {
  it('stands in for a number inside the structural matchers', () => {
    e2eExpect({ total: 0.1 + 0.2 }).toEqual({ total: e2eExpect.closeTo(0.3) });
    e2eExpect({ total: 0.1 + 0.2 }).toStrictEqual({ total: e2eExpect.closeTo(0.3, 10) });
    e2eExpect([0.1 + 0.2]).toContainEqual(e2eExpect.closeTo(0.3));
    e2eExpect({ total: 0.31 }).toMatchObject({ total: e2eExpect.closeTo(0.3, 1) });
    e2eExpect({ total: 0.31 }).not.toEqual({ total: e2eExpect.closeTo(0.3) });
    e2eExpect({ total: '0.3' }).not.toEqual({ total: e2eExpect.closeTo(0.3) });
    e2eExpect(Number.POSITIVE_INFINITY).toEqual(e2eExpect.closeTo(Number.POSITIVE_INFINITY));
    e2eExpect(Number.NEGATIVE_INFINITY).not.toEqual(e2eExpect.closeTo(Number.POSITIVE_INFINITY));
  });

  it('uses the rule of toBeCloseTo: half a unit of the last digit', () => {
    e2eExpect(59.996).toEqual(e2eExpect.closeTo(60));
    e2eExpect(59.99).not.toEqual(e2eExpect.closeTo(60));
    e2eExpect(59.99).toEqual(e2eExpect.closeTo(60, 1));
  });

  it('reads as the number and digits in a failure', () => {
    failsWith(
      () => e2eExpect({ total: 0.31 }).toEqual({ total: e2eExpect.closeTo(0.3) }),
      'expected {"total":0.31} to equal {"total":"CloseTo 0.3 (2 digits)"}',
    );
  });

  it('refuses a sample that is not a number and digits that are not a count', () => {
    vexpect(thrownBy(() => e2eExpect.closeTo('1' as never)).message).toBe('expect.closeTo takes a number, got 1');
    const error = thrownBy(() => e2eExpect.closeTo(1, -1));
    vexpect(error.code).toBe('INVALID_ARGUMENT');
    vexpect(error.message).toBe('expect.closeTo digits must be a non-negative integer, got -1');
  });
});

describe('resolves', () => {
  it('runs a value matcher on what the promise resolves with', async () => {
    await e2eExpect(Promise.resolve(1)).resolves.toBe(1);
    await e2eExpect(Promise.resolve({ a: [1] })).resolves.toEqual({ a: [1] });
    await e2eExpect(Promise.resolve(new Order(1))).resolves.toBeInstanceOf(Order);
    await e2eExpect(Promise.resolve('paid')).resolves.toMatch(/^pa/);
    await e2eExpect(Promise.resolve([{ sku: 'a' }])).resolves.toContainEqual({ sku: 'a' });
    await rejectsWith(e2eExpect(Promise.resolve(1)).resolves.toBe(2), 'expected 1 to be 2');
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

  it('does not read then once its phase has ended', async () => {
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
      // A subclass whose species constructor throws still gets the cancellation.
      class Odd extends Promise<number> {
        static override get [Symbol.species](): PromiseConstructor {
          throw new Error('species boom');
        }
      }
      const odd = runInPollScope(scope, () => e2eExpect(Odd.resolve(1)).resolves.toBe(1));
      vexpect(await odd.then(() => undefined, (cause: unknown) => cause)).toMatchObject({ code: 'CANCELLED' });
      await new Promise((resolve) => setTimeout(resolve, 5));
      vexpect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  });

  it('does not run the matcher when its phase is cut just after the promise settled', async () => {
    for (let ticks = 0; ticks < 8; ticks += 1) {
      const end = new AbortController();
      const cut = new AbortController();
      publishAttempt(
        { attemptId: 'attempt', owner: 'suite', testKind: 'test', assertionTimeout: 5000, budget: new AttemptBudget(cut.signal, new Deadline(10_000)), soft: new SoftFailures() },
        end.signal,
      );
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

  it('reads the then of a thenable once', async () => {
    let reads = 0;
    const thenable = {
      // oxlint-disable-next-line unicorn/no-thenable -- a thenable that is not a Promise is the case under test
      get then(): unknown {
        reads += 1;
        return reads === 1 ? (resolve: (value: number) => void) => resolve(3) : undefined;
      },
    };
    await e2eExpect(thenable).resolves.toBe(3 as never);
    vexpect(reads).toBe(1);
  });

  it('ends with the phase budget, and does not run the matcher on a promise that settles after', async () => {
    const end = new AbortController();
    const cut = new AbortController();
    publishAttempt(
      { attemptId: 'attempt', owner: 'suite', testKind: 'test', assertionTimeout: 5000, budget: new AttemptBudget(cut.signal, new Deadline(10_000)), soft: new SoftFailures() },
      end.signal,
    );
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
    await e2eExpect(Promise.resolve(declined)).resolves.toThrow(PaymentError);
    await rejectsWith(
      e2eExpect(Promise.resolve(() => 1)).resolves.toThrow(),
      'expected the function to throw, but it did not throw',
    );
  });

  it('toThrow takes a resolved error of another realm', async () => {
    const foreign: unknown = runInNewContext('new Error("boom")');
    await e2eExpect(Promise.resolve(foreign)).resolves.toThrow('boom');
    await rejectsWith(
      e2eExpect(Promise.resolve(foreign)).resolves.not.toThrow(),
      'expected the promise not to resolve with an error, but it resolved with [Error: boom]',
    );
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

  it('resolves toMatchSchema to the schema output', async () => {
    const output = await e2eExpect(Promise.resolve({ id: '7' })).resolves.toMatchSchema(z.object({ id: z.coerce.number() }));
    vexpect(output).toEqual({ id: 7 });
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
  it('runs a value matcher on the rejection', async () => {
    await e2eExpect(Promise.reject(new PaymentError('card declined'))).rejects.toBeInstanceOf(PaymentError);
    await e2eExpect(Promise.reject(new PaymentError('card declined'))).rejects.toMatchObject({ message: 'card declined' });
    await e2eExpect(Promise.reject('no')).rejects.toBe('no');
    await e2eExpect(Promise.reject('no')).rejects.not.toBe('yes');
    await e2eExpect(Promise.reject('no')).not.rejects.toBe('yes');
    await rejectsWith(e2eExpect(Promise.reject('no')).rejects.toBe('yes'), 'expected "no" to be "yes"');
  });

  it('hands the matcher a rejection that is itself a promise', async () => {
    const reason = Promise.resolve(42);
    await e2eExpect(Promise.reject(reason)).rejects.toBe(reason);
  });

  it('toThrow checks the rejection without calling it', async () => {
    const rejected = (): Promise<never> => Promise.reject(new PaymentError('card declined'));
    await e2eExpect(rejected()).rejects.toThrow();
    await e2eExpect(rejected()).rejects.toThrow('declined');
    await e2eExpect(rejected()).rejects.toThrow(/^card/);
    await e2eExpect(rejected()).rejects.toThrow(PaymentError);
    await e2eExpect(rejected()).rejects.toThrow(new Error('card declined'));
    await e2eExpect(rejected()).rejects.not.toThrow(TypeError);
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
      'the test body returned before expect(...).resolves.toBe(...) finished; put `await` in front of every expect.poll, resolves, rejects, and toPass matcher',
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
    const end = new AbortController();
    const soft = new SoftFailures();
    publishAttempt(
      {
        attemptId: 'attempt',
        owner: 'suite',
        testKind: 'test',
        assertionTimeout: 5000,
        budget: new AttemptBudget(new AbortController().signal, new Deadline(10_000)),
        soft,
      },
      end.signal,
    );
    try {
      await e2eExpect.soft(Promise.resolve(1)).resolves.toBe(2);
      await e2eExpect.soft(Promise.resolve(1)).resolves.not.toBe(1);
      await e2eExpect.soft(Promise.resolve(1)).rejects.toThrow();
      await e2eExpect.soft(Promise.resolve(1)).resolves.toBe(1);
      vexpect(await e2eExpect.soft(Promise.resolve('x')).resolves.toMatchSchema(z.number())).toBeUndefined();
      vexpect(soft.close()?.message.split('\n').slice(0, 4)).toEqual([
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

describe('the new matchers under expect.poll', () => {
  it('re-reads until a strict or instance matcher holds', async () => {
    let reads = 0;
    const read = (): unknown => (++reads < 3 ? { id: 1, note: undefined } : { id: 1 });
    await e2eExpect.poll(read, { intervals: [1] }).toStrictEqual({ id: 1 });
    vexpect(reads).toBe(3);
    await e2eExpect.poll(() => [{ sku: 'a' }], { intervals: [1] }).toContainEqual({ sku: 'a' });
    await e2eExpect.poll(() => new Order(1), { intervals: [1] }).toBeInstanceOf(Order);
  });
});
