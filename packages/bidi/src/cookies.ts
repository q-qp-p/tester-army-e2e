/**
 * The cookies `browser.setCookies` takes, checked before the URL rule or the
 * browser sees them, as `@e2e-dev/web` checks them (`packages/web/src/cookies.ts`). Tests run as JavaScript, so the `Cookie` type alone is no
 * guard, and a cookie the browser would refuse is the test's mistake, not the
 * engine's.
 */

import { domainToUnicode } from 'node:url';
import { ConfigurationError, rejectUnknownKeys, TestError } from '@e2e-dev/core/engine';
import type { Cookie } from './fixtures.ts';
import type { BrowserName } from './install/index.ts';

const COOKIE_KEYS = ['name', 'value', 'url', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite'] as const;
const SAME_SITE = ['Strict', 'Lax', 'None'] as const;
/** The latest `expires` taken: the end of the year 9999, in seconds. */
const MAX_EXPIRES = 253_402_300_799;

/** Resolves a cookie URL under the harness's URL rule; only http(s) holds cookies. */
export function resolveCookieUrl(url: string, resolveUrl: (url: string) => string): string {
  const target = resolveUrl(url);
  if (!/^https?:/.test(target)) {
    throw new ConfigurationError('POLICY_DENIED', `cookie URL must be http(s): ${target}`);
  }
  return target;
}

/** The absolute URLs `browser.cookies` filters by, or `undefined` for no filter. */
export function resolveCookieUrls(urls: unknown, resolveUrl: (url: string) => string): string[] | undefined {
  if (urls === undefined) return undefined;
  // Array.from reads a hole of a sparse array as undefined, which is refused like any other non-string.
  return Array.from<unknown, string>(Array.isArray(urls) ? urls : [urls], (url) => {
    if (typeof url !== 'string') {
      throw new TestError('INVALID_ARGUMENT', `browser.cookies takes a URL or an array of URLs, got ${describe(url)}`);
    }
    return resolveCookieUrl(url, resolveUrl);
  });
}

/** The step label of a `browser.cookies` call: the URLs as the test wrote them. */
export function cookieUrlsLabel(urls?: unknown): string {
  if (typeof urls === 'string') return urls;
  return Array.isArray(urls) ? urls.filter((url) => typeof url === 'string').join(', ') : '';
}

/** Throws `INVALID_ARGUMENT` naming the first field the `Cookie` type does not allow. */
export function validateCookies(cookies: unknown): asserts cookies is readonly Cookie[] {
  if (!Array.isArray(cookies)) {
    throw new TestError('INVALID_ARGUMENT', `browser.setCookies takes an array of cookies, got ${describe(cookies)}`);
  }
  for (const [index, cookie] of cookies.entries()) {
    const label = `browser.setCookies cookies[${index}]`;
    if (typeof cookie !== 'object' || cookie === null || Array.isArray(cookie)) {
      throw new TestError('INVALID_ARGUMENT', `${label} must be an object, got ${describe(cookie)}`);
    }
    rejectUnknownKeys(label, cookie, COOKIE_KEYS, 'INVALID_ARGUMENT');
    const problem = cookieProblem(cookie);
    if (problem !== undefined) throw new TestError('INVALID_ARGUMENT', `${label} ${problem}`);
  }
}

function cookieProblem(cookie: object): string | undefined {
  const field = (key: (typeof COOKIE_KEYS)[number]): unknown => Reflect.get(cookie, key);
  for (const key of ['name', 'value'] as const) {
    if (typeof field(key) !== 'string') return `${key} must be a string, got ${describe(field(key))}`;
  }
  for (const key of ['url', 'path'] as const) {
    if (field(key) !== undefined && typeof field(key) !== 'string') return `${key} must be a string, got ${describe(field(key))}`;
  }
  const domain = field('domain');
  if (domain !== undefined && (typeof domain !== 'string' || !isHostName(domain))) {
    return `domain must be a host name like "example.com" or ".example.com", got ${describe(domain)}`;
  }
  if (field('url') !== undefined && (domain !== undefined || field('path') !== undefined)) {
    return 'takes url, or domain with an optional path, not both';
  }
  if (field('url') === undefined && domain === undefined) return 'needs a url, or a domain with an optional path';
  const expires = field('expires');
  if (expires !== undefined && !isExpiry(expires)) {
    return `expires must be a Unix timestamp in seconds (not milliseconds), got ${describe(expires)}`;
  }
  for (const key of ['httpOnly', 'secure'] as const) {
    if (field(key) !== undefined && typeof field(key) !== 'boolean') return `${key} must be a boolean, got ${describe(field(key))}`;
  }
  const sameSite = field('sameSite');
  if (sameSite !== undefined && !(SAME_SITE as readonly unknown[]).includes(sameSite)) {
    return `sameSite must be "Strict", "Lax", or "None", got ${describe(sameSite)}`;
  }
  return undefined;
}

/** Seconds from 0 through the end of the year 9999, or `-1` for a session cookie. */
function isExpiry(expires: unknown): boolean {
  return typeof expires === 'number' && (expires === -1 || (expires >= 0 && expires <= MAX_EXPIRES));
}

/**
 * Whether `domain`, less a leading dot, parses back as only that host in the
 * origin `setCookies` checks it under, changed at most in case or to punycode,
 * with no empty label but a trailing dot's. A host the parser rewrites
 * (`1.2.3` to `1.2.0.3`, `%41.com` to `a.com`) would put the URL rule on
 * another host than the cookie's.
 */
function isHostName(domain: string): boolean {
  const host = domain.replace(/^\./, '');
  if (!URL.canParse(`http://${host}`)) return false;
  const url = new URL(`http://${host}`);
  const written = host.toLowerCase();
  const labels = url.hostname.replace(/\.$/, '').split('.');
  return (
    !labels.includes('') &&
    (url.hostname === written || domainToUnicode(url.hostname) === written)
  );
}

/** A value as an error message shows it: a string quoted, another primitive as written, anything else by its kind, never serialized. */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'object' ? 'an object' : typeof value;
}

/**
 * Whether a request to `url` would carry the cookie: its domain matches the
 * URL's host (a leading dot, or a cookie the browser stored for a parent
 * domain, takes every subdomain), its path is a prefix of the URL's path on a
 * segment boundary, and a secure cookie goes only to https or a loopback host.
 */
export function cookieMatchesUrl(cookie: { readonly domain: string; readonly path: string; readonly secure: boolean }, url: string): boolean {
  const target = new URL(url);
  const host = target.hostname.toLowerCase();
  const domain = cookie.domain.toLowerCase().replace(/^\./, '');
  if (host !== domain && !(cookie.domain.startsWith('.') && host.endsWith(`.${domain}`))) return false;
  const path = target.pathname === '' ? '/' : target.pathname;
  const prefix = cookie.path === '' ? '/' : cookie.path;
  if (path !== prefix && !(path.startsWith(prefix) && (prefix.endsWith('/') || path[prefix.length] === '/'))) return false;
  return !cookie.secure || target.protocol === 'https:' || host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/**
 * A stored cookie's SameSite as the fixture names it. The protocol answers
 * `default` for a cookie set with no SameSite: Chromium treats one as `Lax`,
 * which the web engine reports too; Firefox, on the engine's profile, applies
 * none, and refuses `None` on a cookie that is not secure, so the field is
 * left out and the cookie can be set again as it was read.
 */
export function sameSiteOf(sameSite: string | undefined, browser: BrowserName): { sameSite?: 'Strict' | 'Lax' | 'None' } {
  if (sameSite === 'strict') return { sameSite: 'Strict' };
  if (sameSite === 'lax') return { sameSite: 'Lax' };
  if (sameSite === 'none') return { sameSite: 'None' };
  return browser === 'chromium' ? { sameSite: 'Lax' } : {};
}
