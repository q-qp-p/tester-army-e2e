import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { secrets, type JsonValue } from '@e2e-dev/core';
import { ProtocolError } from '@e2e-dev/dom/cdp';
import { ChromiumSurface } from '../../src/chromium/surface.ts';
import type { CdpPage } from '../../src/chromium/page.ts';
import { selectorNode } from '../helpers/locators.ts';
import { driverOf, call, openHandle, startWorker, testPage, type OpenedHandle, type Driver, type AnyWorker, type TestPage } from '../helpers/harness.ts';

describe('screen.evaluate error boundaries', () => {
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let page: TestPage;
  let browser: Driver;

  const cdpPage = (): CdpPage => {
    if (!(opened.handle instanceof ChromiumSurface)) throw new Error('these cases drive the Chromium engine');
    return opened.handle.target(undefined).page;
  };

  beforeAll(async () => {
    ({ worker } = await startWorker());
  });

  beforeEach(async () => {
    opened = await openHandle(worker);
    page = await testPage(opened.handle);
    browser = driverOf(opened.handle, [], { action: 1_000 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await opened.close();
  });

  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(5_000) });
  });

  it.each([
    ['() => { throw new Error("cart is empty"); }', 'cart is empty'],
    ['() => { throw "cart is empty"; }', 'cart is empty'],
    ['() => { throw { message: "cart is empty" }; }', 'cart is empty'],
    ['() => { throw Object.create(null); }', 'Page evaluation threw an unprintable value'],
    ['() => { throw null; }', 'null'],
    ['() => { throw new Error("page.evaluate: Target closed"); }', 'page.evaluate: Target closed'],
  ])('preserves the message of a page exception: %s', async (source, message) => {
    await expect(browser.shown.evaluate(source)).rejects.toMatchObject({ code: 'EVALUATE_FAILED', message });
  });

  it.each([
    'Target closed',
    'Session closed. Most likely the page has been closed.',
  ])('keeps a protocol rejection as infrastructure: %s', async (message) => {
    vi.spyOn(cdpPage(), 'evaluateMainWorld').mockRejectedValueOnce(new ProtocolError('Runtime.callFunctionOn', message));
    await expect(browser.shown.evaluate('() => 1')).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('times out an evaluation that never settles as OPERATION_TIMEOUT', async () => {
    await expect(browser.shown.evaluate('() => new Promise(() => {})')).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('keeps a real page closure during evaluation as infrastructure', async () => {
    const pending = browser.shown.evaluate('async () => { globalThis.__e2eStarted = true; await new Promise(() => {}); }');
    const rejected = pending.catch((cause: unknown) => cause);
    await vi.waitFor(async () => expect(await page.evaluate('globalThis.__e2eStarted === true')).toBe(true));
    await cdpPage().close();
    expect(await rejected).toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('reports a navigation race during evaluation as ENGINE_FAILURE rather than NODE_STALE', async () => {
    await browser.route('http://eval.test/**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Page</title>' }));
    await browser.shown.navigate('http://eval.test/a');
    await expect(browser.shown.evaluate('() => { location.href = "/b"; return new Promise(() => {}); }')).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('page navigated during evaluation'),
    });
  });

  it('preserves JSON results and explicit arguments, and calls a function with one argument when none is given', async () => {
    await expect(browser.shown.evaluate((value: { count: number }) => ({ count: value.count + 1 }), { count: 4 }))
      .resolves.toEqual({ count: 5 });
    await expect(browser.shown.evaluate('async () => ({ success: false, message: "ordinary data" })'))
      .resolves.toEqual({ success: false, message: 'ordinary data' });
    await expect(browser.shown.evaluate('function () { return [arguments.length, typeof arguments[0]]; }')).resolves.toEqual([1, 'undefined']);
    await expect(browser.shown.evaluate('function () { return arguments.length; }', null)).resolves.toBe(1);
    const store = { name: 'Mill' };
    await expect(browser.shown.evaluate((list: { stores: object[]; selected: object }) => list.stores.indexOf(list.selected), { stores: [store], selected: store }))
      .resolves.toBe(0);
    await expect(browser.shown.evaluate((zero: number) => Object.is(zero, -0), -0)).resolves.toBe(true);
    await expect(browser.shown.evaluate((change: { deltas: number[] }) => [Object.is(change.deltas[0], -0), Math.round(-0.2)], { deltas: [-0] }))
      .resolves.toEqual([true, -0]);
  });

  it('sends the argument it validated when an accessor returns a Secret on a later read', async () => {
    let reads = 0;
    const arg = { get token() { reads += 1; return reads === 1 ? 'plain' : secrets.get('token'); } };
    await expect(browser.shown.evaluate((value: { token: string }) => value.token, arg as never)).resolves.toBe('plain');
    expect(reads).toBe(1);
  });

  it('evaluates a string as an expression and calls a function it evaluates to', async () => {
    await page.setContent('<title>Cart</title>');
    await expect(browser.shown.evaluate('document.title')).resolves.toBe('Cart');
    await expect(browser.shown.evaluate('(() => document.title)()')).resolves.toBe('Cart');
    await expect(browser.shown.evaluate('fetch("data:text/plain,ok").then((response) => response.text())')).resolves.toBe('ok');
    await expect(browser.shown.evaluate('(name) => document[name]', 'title')).resolves.toBe('Cart');
  });

  it('lets the page\'s error handlers read what the code it started throws and rejects with', async () => {
    await page.setContent('<script>window.seen = []; window.onerror = (message) => seen.push(message); addEventListener("unhandledrejection", (event) => seen.push(event.reason.message));</script>');
    await browser.shown.evaluate('() => { setTimeout(() => { throw new Error("boom"); }); setTimeout(() => { void Promise.reject(new Error("nope")); }); }');
    await vi.waitFor(async () => expect(await page.evaluate('window.seen')).toEqual(['Uncaught Error: boom', 'nope']));
  });

  it('rejects invalid JSON results and syntax as test errors', async () => {
    await expect(browser.shown.evaluate('() => Infinity')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(browser.shown.evaluate('() => {')).rejects.toMatchObject({ code: 'EVALUATE_FAILED' });
    await expect(browser.shown.evaluate('() => {', null)).rejects.toMatchObject({ code: 'EVALUATE_FAILED' });
    await expect(browser.shown.evaluate('() => new Date()')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'evaluate result must be JSON-safe' });
    await expect(browser.shown.evaluate('() => { try { document.querySelector("!!"); } catch (error) { return error; } }'))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'evaluate result must be JSON-safe' });
    await expect(browser.shown.evaluate('() => ({ missing: undefined })')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(browser.shown.evaluate('() => { const cart = {}; cart.self = cart; return cart; }')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'evaluate result contains a cycle' });
  });

  it.each([
    ['a class extending null', 'new (class Draft extends null { constructor() { return Object.create(new.target.prototype) } get sku() { return 42 } })()'],
    ['a custom prototype', 'Object.create(Object.assign(Object.create(null), { sku: 42 }))'],
    ['a borrowed constructor', 'Object.create(Object.assign(Object.create(null), { constructor: Object }))'],
    ['a fabricated constructor chain', `() => {
      const prototype = Object.create(null);
      prototype.sku = 42;
      prototype.constructor = function Draft() {};
      Object.setPrototypeOf(prototype.constructor, Object.setPrototypeOf(function () {}, prototype));
      return Object.create(prototype);
    }`],
    ['a fabricated valueOf chain', `() => {
      const prototype = Object.create(null);
      prototype.valueOf = Object.setPrototypeOf(function valueOf() {}, Object.setPrototypeOf(function () {}, prototype));
      return Object.create(prototype);
    }`],
    ['a constructor getter', `() => {
      const prototype = Object.defineProperty(Object.create(null), 'constructor', { get() { throw Error() } });
      Object.defineProperty(Object.prototype, 'value', { get() { throw Error() } });
      return Object.create(prototype);
    }`],
  ])('rejects a result with %s even when its prototype inherits from null', async (_, source) => {
    await expect(browser.shown.evaluate(source)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it.each(['function () {}', 'function () {}.bind(null)', 'new Proxy(function () {}, {})'])(
    'rejects a borrowed native method with a fabricated parent %s', async (parent) => {
      await expect(browser.shown.evaluate(`() => {
        const prototype = Object.assign(Object.create(null), { sku: 42, valueOf: Object.prototype.valueOf });
        Object.setPrototypeOf(prototype.valueOf, Object.setPrototypeOf(${parent}, prototype));
        return Object.create(prototype);
      }`)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    },
  );

  it.each(['Array.isArray', 'Function.prototype'])('does not invoke a toString accessor on %s', async (object) => {
    await page.setContent(`<script>Object.defineProperty(${object}, 'toString', { get() { throw Error() } })</script>`);
    await expect(browser.shown.evaluate('42')).resolves.toBe(42);
  });

  it.each([
    'delete Object.prototype.constructor',
    'Object.prototype.constructor = null',
    'delete Object.prototype.valueOf; delete Object.prototype.hasOwnProperty',
  ])(
    'preserves plain iframe objects after %s', async (change) => {
      await page.setContent(`<iframe srcdoc="<script>window.draft = { sku: 42 }; ${change}</script>"></iframe>`);
      await expect(browser.shown.evaluate('frames[0].draft')).resolves.toEqual({ sku: 42 });
    },
  );

  it('does not call an iframe prototype getter when checking its realm', async () => {
    await page.setContent(`<iframe srcdoc="<script>
      window.draft = { sku: 42 };
      Object.defineProperty(Object.prototype, 'valueOf', { get() { throw Error() } });
    </script>"></iframe>`);
    await expect(browser.shown.evaluate('frames[0].draft')).resolves.toEqual({ sku: 42 });
  });

  it('returns JSON only', async () => {
    await page.setContent('<div></div><iframe srcdoc="<script>window.draft = { text: \'hello\' }; window.saved = new Date(0);</script>"></iframe>');
    await expect(browser.shown.evaluate('frames[0].draft')).resolves.toEqual({ text: 'hello' });
    await expect(browser.shown.evaluate('frames[0].saved')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'evaluate result must be JSON-safe' });
    await expect(browser.shown.evaluate('() => document.querySelector("div").getBoundingClientRect()'))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: 'evaluate result must be JSON-safe' });
    await expect(browser.shown.evaluate('() => document.body')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(browser.shown.evaluate('() => document.querySelector("div").getBoundingClientRect().toJSON()'))
      .resolves.toMatchObject({ width: expect.any(Number) });
    const [first, second] = await browser.shown.evaluate('() => { const item = { sku: "a" }; return [item, item]; }') as JsonValue[];
    expect(first).toEqual({ sku: 'a' });
    expect(second).toBe(first);
    await expect(browser.shown.evaluate('() => "quote \\" line\\n\\u2028 \\ud83d\\ude00 lone \\ud800"'))
      .resolves.toBe('quote " line\n\u2028 \ud83d\ude00 lone \ud800');
  });

  it('returns a result after the page deletes or replaces the globals the transport could use', async () => {
    await expect(browser.shown.evaluate('(delete Object.defineProperty, Object.freeze(Object.prototype), (input) => input.count)', { count: 4 })).resolves.toBe(4);
    await expect(browser.shown.evaluate('(input) => Object.entries(input)', JSON.parse('{"count":5,"constructor":"Mill","__proto__":1}') as JsonValue))
      .resolves.toEqual([['count', 5], ['constructor', 'Mill'], ['__proto__', 1]]);
    await expect(browser.shown.evaluate(
      '() => { delete window.Array; window.Map = 1; window.JSON = 1; window.Object = 1; window.String = 1; return { items: [1, "two"], ok: true }; }',
    )).resolves.toEqual({ items: [1, 'two'], ok: true });
  });

  it('keeps evaluating and locating once the page replaced Map and deleted other built-ins', async () => {
    await page.setContent('<div>cart</div><script>window.Map = 1; for (const name of ["Set", "WeakMap", "WeakRef", "Symbol", "Array", "JSON", "Element"]) delete window[name];</script>');
    await expect(browser.shown.evaluate('() => typeof window.Map')).resolves.toBe('number');
    await expect(opened.handle.locate(selectorNode('div'), call({ timeoutMs: 5_000 }))).resolves.toHaveLength(1);
  });

  it('returns each object the page returned once the page replaced Map with one that lacks methods or lies', async () => {
    await page.setContent('<script>window.Map = class {};</script>');
    await expect(browser.shown.evaluate('() => { const item = { sku: "a" }; return [item, item]; }')).resolves.toEqual([{ sku: 'a' }, { sku: 'a' }]);
    await page.setContent('<script>window.Map = class { set(key, id) { this.last = id; } get() { return this.last >= 1 ? 1 : undefined; } };</script>');
    await expect(browser.shown.evaluate('() => [{ sku: "a" }, { sku: "b" }]')).resolves.toEqual([{ sku: 'a' }, { sku: 'b' }]);
  });

  it('runs keepNames output after the code deleted Object', async () => {
    await expect(browser.shown.evaluate('() => { delete window.Object; return __name(() => 1, "pick").name; }')).resolves.toBe('pick');
  });

  it('keeps returning results on a page that deleted Array and JSON and hid __proto__', async () => {
    await page.setContent('<script>delete window.Array; delete window.JSON; delete Object.prototype.__proto__;</script>');
    await expect(browser.shown.evaluate((n: number) => ({ items: [n, 'two'] }), 1)).resolves.toEqual({ items: [1, 'two'] });
    await expect(browser.shown.evaluate('() => [1, 2]')).resolves.toEqual([1, 2]);
  });
});
