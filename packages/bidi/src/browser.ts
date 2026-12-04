/**
 * The `browser` fixture: what a test asks of the browser rather than of a
 * control on the page. The harness records each call as a `browser.<method>`
 * step bounded by the action timeout, or by the test timeout for a
 * navigation.
 */

import {
  ConfigurationError,
  Deadline,
  describePattern,
  EngineError,
  isSecret,
  matchesText,
  pollCondition,
  rejectUnknownOptions,
  stepTimeout,
  TestError,
  toTextPattern,
  urlMatches,
  validateJsonValue,
  withTimeout,
  type EngineFixtureContext,
  type Expectable,
  type FixtureOperation,
  type FixtureOperations,
  type JsonValue,
  type Locator,
  type LocatorExpression,
  type OperationContext,
} from '@e2e-dev/core/engine';
import { cookieMatchesUrl, cookieUrlsLabel, resolveCookieUrl, resolveCookieUrls, validateCookies } from './cookies.ts';
import type { DialogHandler } from './dialogs.ts';
import { decodeEvaluation, evaluationDeclaration, localValue, pageFunctionSource } from './evaluation.ts';
import type { BidiBrowser, BidiBrowserExpectation, BidiBrowserTab, Cookie, CookieFilter, FrameScreen } from './fixtures.ts';
import { hasKey } from './input.ts';
import { unsupported } from './errors.ts';
import { isSize } from './options.ts';
import type { BidiSurface, BrowserCookie } from './surface.ts';
import type { Tab } from './tab.ts';
import { urlPattern, describeExpectedUrl } from './url-glob.ts';

/** One read of a matcher poll: whether the condition holds (undefined: nothing to read yet), and what was seen. */
interface Sample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/** What names one poll: the call its timeout belongs to, and the heading of its failure. */
interface PollCall {
  readonly api: string;
  readonly name: string;
  readonly negated: boolean;
}

/** Builds the `browser` fixture for one attempt over the worker's surface. */
export function createBrowserFixture(surface: BidiSurface, context: EngineFixtureContext): BidiBrowser {
  /** One handle per tab, so the same tab is the same object for the attempt. */
  const handles = new WeakMap<Tab, BidiBrowserTab>();
  const tabAction: FixtureOperation = { kind: 'resource' };
  /** Runs one fixture call after the dialog check every step makes first: a dialog nothing answered fails this call, as it fails an action. */
  const guarded = async <T>(call: () => Promise<T>): Promise<T> => {
    surface.failOnDialog();
    return await call();
  };
  const handle = (tab: Tab): BidiBrowserTab => {
    const known = handles.get(tab);
    if (known !== undefined) return known;
    const made = context.fixture<BidiBrowserTab>(
      'tab',
      {
        url: () => guarded(() => surface.currentUrl(tab, context.operation())),
        title: () => guarded(() => surface.titleOf(tab, context.operation())),
        isActive: () => !tab.closed && surface.openTabs().includes(tab) && shown() === tab,
        isClosed: () => tab.closed,
        activate: () => guarded(() => surface.showTab(tab, context.operation())),
        close: () => guarded(() => surface.closeOne(tab, context.operation())),
      },
      { url: tabAction, title: tabAction, activate: tabAction, close: tabAction },
    );
    handles.set(tab, made);
    return made;
  };
  const shown = (): Tab | undefined => {
    try {
      return surface.shownTab();
    } catch {
      return undefined;
    }
  };

  /** Relative URLs and URL matching need the configured base; resolving the empty reference yields it, or lets the harness raise `APP_URL_REQUIRED`. */
  const baseHref = (): string => context.app.resolveUrl('');

  /** A navigation's budget: the call's own timeout, else the test timeout, since a document load is not an action. */
  const navigationOperation = (api: string, options: { readonly timeout?: number } | undefined): OperationContext =>
    context.operation(stepTimeout(options?.timeout, api) ?? context.timeouts.test);

  const currentUrl = (deadline?: Deadline): Promise<string> => surface.currentUrl(surface.shownTab(), context.operation(deadline?.remaining()));
  const currentTitle = (deadline?: Deadline): Promise<string> => surface.titleOf(surface.shownTab(), context.operation(deadline?.remaining()));

  /** Polls `read` until it matches, or fails with the last read once the assertion timeout (or `timeout`) is over. */
  const poll = async (call: PollCall, label: string, read: (deadline: Deadline) => Promise<Sample>, timeout: number | undefined): Promise<void> => {
    const deadline = new Deadline(context.operation(stepTimeout(timeout, call.api) ?? context.timeouts.assertion).timeoutMs);
    let last: Sample | undefined;
    await pollCondition({
      deadline,
      signal: context.signal,
      negated: call.negated,
      evaluate: async () => {
        // A dialog nothing answered fails this step, as it fails any other.
        surface.failOnDialog();
        try {
          last = await read(deadline);
        } catch (cause) {
          // A read under a navigation finds no document: the next one reads the page that replaced it.
          if (!(cause instanceof EngineError && cause.retryable)) throw cause;
          last = { matches: undefined, observed: last?.observed ?? 'nothing: the page was loading' };
        }
        surface.failOnDialog();
        return last.matches;
      },
      onTimeout: (cause) =>
        new TestError('ASSERTION_FAILED', `${call.name} failed\nexpected: ${call.negated ? 'not ' : ''}${label}\nobserved: ${last?.observed ?? 'nothing'}`, cause === undefined ? undefined : { cause }),
    });
  };

  const expectation = (negated: boolean): BidiBrowserExpectation => {
    const call = (api: string): PollCall => ({ api, name: `expect.${negated ? 'not.' : ''}${api}`, negated });
    const validate = (api: string, options: object | undefined, keys: readonly string[] = ['timeout']): void => rejectUnknownOptions(`expect.${negated ? 'not.' : ''}${api}`, options, keys);
    return {
      get not() {
        return expectation(!negated);
      },
      toHaveURL(expected, options) {
        validate('toHaveURL', options, ['ignoreCase', 'timeout']);
        const ignoreCase = options?.ignoreCase;
        if (ignoreCase !== undefined && typeof ignoreCase !== 'boolean') throw new TestError('INVALID_ARGUMENT', `expect.${negated ? 'not.' : ''}toHaveURL option ignoreCase must be a boolean`);
        const target = baseHref();
        return poll(
          call('toHaveURL'),
          `URL ${describeExpectedUrl(expected, target)}${ignoreCase === true ? ' (ignoring case)' : ''}`,
          async (deadline) => {
            const url = await currentUrl(deadline);
            return { matches: urlMatches(url, expected, target, ignoreCase), observed: `URL ${url}` };
          },
          options?.timeout,
        );
      },
      toHaveTitle(expected, options) {
        validate('toHaveTitle', options);
        const pattern = toTextPattern(expected, { exact: true });
        return poll(
          call('toHaveTitle'),
          `title ${describePattern(pattern)}`,
          async (deadline) => {
            const title = await currentTitle(deadline);
            return { matches: matchesText(title, pattern), observed: `title ${JSON.stringify(title)}` };
          },
          options?.timeout,
        );
      },
      toHaveClass(target, expected, options) {
        validate('toHaveClass', options);
        const pattern = toTextPattern(expected, { exact: true });
        return poll(
          call('toHaveClass'),
          `class ${describePattern(pattern)}`,
          async (deadline) => {
            let value: string | null | undefined;
            try {
              // A locator read takes the action timeout; the poll's deadline is the tighter bound.
              value = await withTimeout(readClass(target), deadline.remaining(), () => new EngineError('OPERATION_TIMEOUT', 'class read timed out', { retryable: false }));
            } catch (cause) {
              if ((cause as { readonly code?: unknown }).code === 'LOCATOR_NOT_FOUND') return { matches: undefined, observed: 'no node' };
              throw cause;
            }
            if (value === undefined) return { matches: undefined, observed: 'no node' };
            // An absent attribute is no class list at all, which '' does not match.
            if (value === null) return { matches: false, observed: 'no class attribute' };
            return { matches: matchesText(value.trim().split(/\s+/).join(' '), pattern), observed: `class ${JSON.stringify(value)}` };
          },
          options?.timeout,
        );
      },
    };
  };

  const plainText = (value: unknown, method: string): string => {
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', `browser.keyboard.${method} cannot take a secret: fill it into a field with locator.fill`);
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `browser.keyboard.${method} takes a string`);
    return value;
  };
  const keyName = (value: unknown, method: string): string => {
    const name = plainText(value, method);
    if (!hasKey(name)) throw unsupported(`the keyboard has no key ${JSON.stringify(name)}: name a key such as "Shift" or "Enter", or a character of a US keyboard`);
    return name;
  };
  const numbers = (call: string, ...values: readonly unknown[]): void => {
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new TestError('INVALID_ARGUMENT', `browser.mouse.${call} takes two numbers`);
  };

  const browser: Omit<BidiBrowser, keyof Expectable<BidiBrowserExpectation>> = {
    get name() {
      return surface.identity().name as BidiBrowser['name'];
    },
    get version() {
      return surface.identity().version;
    },
    async goto(url, options) {
      rejectUnknownOptions('browser.goto', options, ['waitUntil', 'timeout']);
      const waitUntil = options?.waitUntil ?? 'load';
      if (waitUntil !== 'load' && waitUntil !== 'domcontentloaded') {
        throw new TestError('INVALID_ARGUMENT', `browser.goto({ waitUntil }) takes 'load' or 'domcontentloaded' on a bidi() target, not ${JSON.stringify(waitUntil)}`);
      }
      const resolved = context.app.resolveUrl(url);
      await surface.navigate(surface.shownTab(), resolved, waitUntil === 'load' ? 'complete' : 'interactive', navigationOperation('browser.goto', options));
    },
    async reload(options) {
      rejectUnknownOptions('browser.reload', options, ['timeout']);
      await surface.reload(surface.shownTab(), navigationOperation('browser.reload', options));
    },
    async back(options) {
      rejectUnknownOptions('browser.back', options, ['timeout']);
      await surface.traverse(surface.shownTab(), -1, navigationOperation('browser.back', options));
    },
    async forward(options) {
      rejectUnknownOptions('browser.forward', options, ['timeout']);
      await surface.traverse(surface.shownTab(), 1, navigationOperation('browser.forward', options));
    },
    url: () => currentUrl(),
    title: () => currentTitle(),
    waitForURL(url, options) {
      rejectUnknownOptions('browser.waitForURL', options, ['timeout']);
      const { matches, label } = urlPattern(toTextPattern(url), baseHref);
      return poll({ api: 'browser.waitForURL', name: 'browser.waitForURL', negated: false }, `URL ${label}`, async (deadline) => {
        const current = await currentUrl(deadline);
        return { matches: matches(current), observed: `URL ${current}` };
      }, options?.timeout);
    },
    locator: (selector) => context.locator({ kind: 'selector', selector: requireSelector('browser.locator', selector) }),
    frameLocator: (selector) => frameScreen(context, [requireSelector('browser.frameLocator', selector)]),
    async evaluate<T extends JsonValue>(fn: string | ((arg?: never) => T | Promise<T>), arg?: JsonValue): Promise<T> {
      if (typeof fn !== 'string' && typeof fn !== 'function') throw new TestError('INVALID_ARGUMENT', 'browser.evaluate takes a function or a string expression');
      if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'browser.evaluate cannot take a secret as its argument: fill it into a field with locator.fill');
      const source = typeof fn === 'string' ? fn : pageFunctionSource(fn);
      validateJsonValue(arg, 'evaluate argument');
      const declaration = evaluationDeclaration(source, arg !== undefined);
      const report = await surface.evaluate(surface.shownTab(), declaration, localValue(arg), context.operation());
      return decodeEvaluation(report) as T;
    },
    async cookies(urls) {
      const targets = resolveCookieUrls(urls, context.app.resolveUrl);
      const all = await guarded(() => surface.cookies(context.operation()));
      const kept = targets === undefined ? all : all.filter((cookie) => targets.some((url) => cookieMatchesUrl({ domain: cookie.domain, path: cookie.path ?? '/', secure: cookie.secure === true }, url)));
      return kept.map(
        (cookie): Cookie => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path ?? '/',
          ...(cookie.expires === undefined || cookie.expires < 0 ? {} : { expires: Math.floor(cookie.expires) }),
          httpOnly: cookie.httpOnly === true,
          secure: cookie.secure === true,
          ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
        }),
      );
    },
    async setCookies(cookies) {
      validateCookies(cookies);
      const scheme = new URL(baseHref()).protocol === 'https:' ? 'https' : 'http';
      // The harness's URL rule decides which cookie targets are admitted; a domain cookie is checked as the origin it would be sent to.
      const stored = cookies.map((cookie): BrowserCookie => {
        const target = resolveCookieUrl(cookie.url === undefined ? `${scheme}://${cookie.domain.replace(/^\./, '')}` : cookie.url, context.app.resolveUrl);
        const where = cookie.url === undefined ? { domain: cookie.domain, path: cookie.path ?? '/' } : urlCookieScope(target);
        return {
          name: cookie.name,
          value: cookie.value,
          ...where,
          ...(cookie.expires === undefined || cookie.expires === -1 ? {} : { expires: cookie.expires }),
          ...(cookie.httpOnly === undefined ? {} : { httpOnly: cookie.httpOnly }),
          ...(cookie.secure === undefined ? {} : { secure: cookie.secure }),
          ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
        };
      });
      await guarded(() => surface.setCookies(stored, context.operation()));
    },
    async clearCookies(options) {
      rejectUnknownOptions('browser.clearCookies', options, ['name', 'domain', 'path']);
      for (const field of ['name', 'domain', 'path'] as const) {
        const value = options?.[field];
        if (value !== undefined && typeof value !== 'string' && !(value instanceof RegExp)) throw new TestError('INVALID_ARGUMENT', `browser.clearCookies ${field} must be a string or RegExp`);
      }
      if (options === undefined || (options.name === undefined && options.domain === undefined && options.path === undefined)) {
        await guarded(() => surface.clearCookies(undefined, context.operation()));
        return;
      }
      const all = await guarded(() => surface.cookies(context.operation()));
      await guarded(() => surface.clearCookies(all.filter((cookie) => cookieFilterMatches(options, cookie)), context.operation()));
    },
    async setViewport(size) {
      if (!isSize(size)) throw new TestError('INVALID_ARGUMENT', 'browser.setViewport takes { width, height }, whole CSS pixels above 0');
      await guarded(() => surface.resize({ width: size.width, height: size.height }, context.operation()));
      context.attachViewport({ width: size.width, height: size.height, scale: 1 });
    },
    // Async so the harness records the registration as a `browser.onDialog` step.
    async onDialog(handler: DialogHandler) {
      if (handler !== 'accept' && handler !== 'dismiss' && typeof handler !== 'function') {
        throw new TestError('INVALID_ARGUMENT', "browser.onDialog() takes 'accept', 'dismiss', or a function that answers the dialog");
      }
      const off = surface.onDialog(handler);
      return () => {
        off();
        return Promise.resolve();
      };
    },
    tabs: () => surface.openTabs().map(handle),
    async waitForPopup(trigger, options) {
      rejectUnknownOptions('browser.waitForPopup', options, ['timeout']);
      if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', 'browser.waitForPopup() takes the function that opens the tab');
      return handle(await surface.waitForPopup(trigger, context.operation(stepTimeout(options?.timeout, 'browser.waitForPopup'))));
    },
    newTab: async () => handle(await guarded(() => surface.openTab(context.operation()))),
    keyboard: {
      press: (key) => surface.pressKey(plainText(key, 'press'), context.operation()),
      async down(key) {
        const name = keyName(key, 'down');
        await surface.input('keyboard.down', (tab, budget) => budget.send(() => tab.keyboard.down(name)), context.operation());
      },
      async up(key) {
        const name = keyName(key, 'up');
        await surface.input('keyboard.up', (tab, budget) => budget.send(() => tab.keyboard.up(name)), context.operation());
      },
      async type(text) {
        const typed = plainText(text, 'type');
        await surface.input('keyboard.type', (tab, budget) => budget.send(() => tab.keyboard.type(typed)), context.operation());
      },
    },
    mouse: {
      async move(x, y) {
        numbers('move(x, y)', x, y);
        await surface.input('mouse.move', (tab, budget) => budget.send(() => tab.mouse.move(x, y)), context.operation());
      },
      async wheel(deltaX, deltaY) {
        numbers('wheel(deltaX, deltaY)', deltaX, deltaY);
        await surface.input('mouse.wheel', (tab, budget) => budget.send(() => tab.mouse.wheel(deltaX, deltaY)), context.operation());
      },
      down: () => surface.input('mouse.down', (tab, budget) => budget.send(() => tab.mouse.down()), context.operation()),
      up: () => surface.input('mouse.up', (tab, budget) => budget.send(() => tab.mouse.up()), context.operation()),
    },
  };

  const action: FixtureOperation = { kind: 'resource' };
  const navigationCall = { kind: 'resource', timeout: false } as const;
  const matchers: FixtureOperations<BidiBrowserExpectation> = {
    toHaveURL: { kind: 'assertion', timeout: false, label: (expected) => String(expected) },
    toHaveTitle: { kind: 'assertion', timeout: false, label: (expected) => String(expected) },
    toHaveClass: { kind: 'assertion', timeout: false, label: (_target, expected) => String(expected) },
    get not() {
      return matchers;
    },
  };
  return context.fixture('browser', context.expectable(browser, () => context.fixture('expect', expectation(false), matchers)), {
    goto: { ...navigationCall, label: (url) => String(url) },
    reload: navigationCall,
    back: navigationCall,
    forward: navigationCall,
    url: action,
    title: action,
    waitForURL: { ...navigationCall, verifies: true, label: (url) => String(url) },
    evaluate: action,
    cookies: { ...action, label: cookieUrlsLabel },
    setCookies: action,
    clearCookies: action,
    setViewport: action,
    onDialog: action,
    waitForPopup: { ...action, timeout: false },
    newTab: action,
    keyboard: {
      down: { ...action, label: (key) => String(key) },
      up: { ...action, label: (key) => String(key) },
      press: { ...action, label: (key) => String(key) },
      type: { ...action, label: (text) => `${typeof text === 'string' ? [...text].length : 0} chars` },
    },
    mouse: { move: action, wheel: action, down: action, up: action },
  });
}

function requireSelector(method: string, selector: unknown): string {
  if (typeof selector !== 'string' || selector.length === 0) throw new TestError('INVALID_LOCATOR', `${method}() requires a nonempty selector`);
  return selector;
}

/**
 * The scope for the innermost of `frames` (outermost first). Every query and
 * both escape hatches compile through the same `frame` chain, so a `locator`
 * inside it resolves against the innermost document.
 */
function frameScreen(context: EngineFixtureContext, frames: readonly string[]): FrameScreen {
  const scope = (expression: LocatorExpression): LocatorExpression => frames.reduceRight<LocatorExpression>((source, selector) => ({ kind: 'frame', selector, source }), expression);
  return Object.assign(context.screen(scope), {
    locator: (selector: string) => context.locator(scope({ kind: 'selector', selector: requireSelector('locator', selector) })),
    frameLocator: (selector: string) => frameScreen(context, [...frames, requireSelector('frameLocator', selector)]),
  });
}

/**
 * The class attribute of one match, undefined while nothing matches. A read
 * waits for its match until the action timeout, so the poll samples absence
 * first: a node that never arrives stays an assertion failure.
 */
async function readClass(target: Locator): Promise<string | null | undefined> {
  if ((await target.count()) === 0) return undefined;
  return target.getAttribute('class');
}

/** Where a cookie set for a URL applies: the URL's host, and its path up to the last slash. */
function urlCookieScope(url: string): { readonly domain: string; readonly path: string } {
  const parsed = new URL(url);
  const slash = parsed.pathname.lastIndexOf('/');
  return { domain: parsed.hostname, path: slash <= 0 ? '/' : parsed.pathname.slice(0, slash) };
}

/** Whether a cookie matches every field of a `clearCookies` filter: a string exactly, a RegExp by test. */
function cookieFilterMatches(filter: CookieFilter, cookie: BrowserCookie): boolean {
  const field = (wanted: string | RegExp | undefined, value: string): boolean => wanted === undefined || (typeof wanted === 'string' ? wanted === value : new RegExp(wanted.source, wanted.flags.replace(/[gy]/g, '')).test(value));
  return field(filter.name, cookie.name) && field(filter.domain, cookie.domain) && field(filter.path, cookie.path ?? '/');
}

/** Whether a value is a secret handle or holds one in an array or a plain object, at any depth. */
function holdsSecret(value: unknown, seen = new Set<unknown>()): boolean {
  if (isSecret(value)) return true;
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value);
  return (Array.isArray(value) ? value : Object.values(value)).some((item) => holdsSecret(item, seen));
}
