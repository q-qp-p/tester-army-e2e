import { rejectUnknownOptions, TestError } from '@e2e-dev/core/engine';
import type { Protocol } from 'devtools-protocol';
import type { Session } from '@e2e-dev/dom/cdp';
import type { Cookie, CookieFilter } from '../browser.ts';
import { resolveCookieUrl, validateCookies } from '../cookies.ts';
import type { StorageSnapshot } from '../storage-state.ts';

function matches(cookie: Protocol.Network.Cookie, url: URL): boolean {
  const { hostname, pathname, protocol } = url;
  if (protocol !== 'https:' && protocol !== 'http:') return false;
  const local = hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  if (cookie.secure && protocol !== 'https:' && !local) return false;
  if (hostname !== cookie.domain && !(cookie.domain.startsWith('.') && `.${hostname}`.endsWith(cookie.domain))) return false;
  return pathname === cookie.path || (pathname.startsWith(cookie.path) && (cookie.path.endsWith('/') || pathname[cookie.path.length] === '/'));
}

export async function getCookies(root: Session, browserContextId: string | undefined, urls?: readonly string[]): Promise<Cookie[]> {
  if (urls?.length === 0) return [];
  const targets = urls?.map((url) => new URL(url));
  const { cookies } = await root.send('Storage.getCookies', browserContextId === undefined ? {} : { browserContextId });
  return cookies.filter((cookie) => targets === undefined || targets.some((url) => matches(cookie, url)))
    .map(({ name, value, domain, path, expires, httpOnly, secure, sameSite }) => ({
      name, value, domain, path, httpOnly, secure, ...(sameSite === undefined ? {} : { sameSite }),
      ...(expires >= 0 ? { expires: Math.floor(expires) } : {}),
    }));
}

export async function setCookies(
  root: Session,
  browserContextId: string | undefined,
  cookies: readonly Cookie[],
  baseHref: () => string,
  resolveUrl: (url: string) => string,
): Promise<void> {
  validateCookies(cookies);
  const scheme = new URL(baseHref()).protocol === 'https:' ? 'https' : 'http';
  const batch = cookies.map((cookie, index): Protocol.Network.CookieParam => {
    if (cookie.url === undefined) {
      resolveCookieUrl(`${scheme}://${cookie.domain.replace(/^\./, '')}`, resolveUrl);
      if (cookie.sameSite === 'None' && cookie.secure !== true) {
        throw new TestError('INVALID_ARGUMENT', `context.setCookies cookies[${index}] sameSite "None" requires secure: true`);
      }
      return { ...cookie, path: cookie.path ?? '/' };
    }
    const { url: rawUrl, ...rest } = cookie;
    const url = new URL(resolveCookieUrl(rawUrl, resolveUrl));
    const effectiveSecure = cookie.secure ?? url.protocol === 'https:';
    if (cookie.sameSite === 'None' && !effectiveSecure) {
      throw new TestError('INVALID_ARGUMENT', `context.setCookies cookies[${index}] sameSite "None" requires secure: true`);
    }
    return {
      ...rest,
      ...(cookie.secure === false && url.protocol === 'https:' ? {} : { url: url.href }),
      domain: url.hostname,
      secure: effectiveSecure,
      path: url.pathname.lastIndexOf('/') > 0 ? url.pathname.slice(0, url.pathname.lastIndexOf('/')) : '/',
    };
  });
  await root.send('Storage.setCookies', { cookies: batch, ...(browserContextId === undefined ? {} : { browserContextId }) });
}

export function savedCookieParams(cookie: StorageSnapshot['cookies'][number]): Protocol.Network.CookieParam {
  const { name, value, domain, path, secure, expires, sameSite, httpOnly, partitionKey, _crHasCrossSiteAncestor } = cookie;
  return {
    name, value, domain, path,
    ...(secure === undefined ? {} : { secure }), ...(expires === undefined ? {} : { expires }),
    ...(sameSite === undefined ? {} : { sameSite }), ...(httpOnly === undefined ? {} : { httpOnly }),
    ...(partitionKey === undefined ? {} : { partitionKey: { topLevelSite: partitionKey, hasCrossSiteAncestor: _crHasCrossSiteAncestor ?? true } }),
  };
}

export async function clearCookies(root: Session, page: Session | undefined, browserContextId: string | undefined, filter?: CookieFilter): Promise<void> {
  const fields = ['name', 'domain', 'path'] as const;
  rejectUnknownOptions('context.clearCookies', filter, fields);
  const tests = fields.map((key) => {
    const value = filter?.[key];
    if (value !== undefined && typeof value !== 'string' && !(value instanceof RegExp)) {
      throw new TestError('INVALID_ARGUMENT', `context.clearCookies ${key} must be a string or RegExp`);
    }
    return { key, value };
  });
  const context = browserContextId === undefined ? {} : { browserContextId };
  if (tests.every(({ value }) => value === undefined)) return root.send('Storage.clearCookies', context);
  const { cookies } = await root.send('Storage.getCookies', context);
  const selected = cookies.filter((cookie) => tests.every(({ key, value }) =>
    value === undefined || (typeof value === 'string' ? cookie[key] === value : new RegExp(value).test(cookie[key])),
  ));
  if (selected.length === 0) return;
  if (page !== undefined) {
    try {
      await Promise.all(selected.map(({ name, domain, path, partitionKey }) =>
        page.send('Network.deleteCookies', { name, domain, path, ...(partitionKey === undefined ? {} : { partitionKey }) })));
      return;
    } catch (cause) {
      if (!page.isDetached()) throw cause;
    }
  }
  await root.send('Storage.setCookies', {
    ...context,
    cookies: selected.map(({ name, value, domain, path, secure, httpOnly, partitionKey }) => ({
      name, value, domain, path, secure, httpOnly, expires: 1, ...(partitionKey === undefined ? {} : { partitionKey }),
    })),
  });
}
