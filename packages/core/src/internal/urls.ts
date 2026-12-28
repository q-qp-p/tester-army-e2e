import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigurationError } from './errors.ts';
import { testPattern } from './regexp.ts';
import { toTextPattern, withIgnoreCase } from './text.ts';

export interface NormalizedBaseUrl {
  /** Serialized base URL without trailing artifacts beyond the normalized path. */
  readonly href: string;
  readonly origin: string;
  readonly basePath: string;
}

/**
 * Parses and normalizes the app base URL. Rejects userinfo, query, and
 * fragment. WHATWG parsing handles IDNA ASCII hosts, dot segments, and
 * default-port removal. A URL without a scheme gets `https://`, or `http://`
 * for a loopback host, so `tester.army` and `localhost:3000` both work as-is.
 * A `file:` URL names one file on this machine (see `fileBase`).
 */
export function normalizeBaseUrl(raw: string): NormalizedBaseUrl {
  let url: URL;
  try {
    url = new URL(withScheme(raw));
  } catch {
    throw new ConfigurationError('INVALID_APP_URL', 'invalid app URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ConfigurationError('INVALID_APP_URL', 'app URL must not contain userinfo');
  }
  if (url.href.includes('?')) {
    throw new ConfigurationError('INVALID_APP_URL', 'app URL must not contain a query');
  }
  if (url.href.includes('#')) {
    throw new ConfigurationError('INVALID_APP_URL', 'app URL must not contain a fragment');
  }
  if (url.protocol === 'file:') return fileBase(url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigurationError('INVALID_APP_URL', 'app URL must be http(s), or a file: URL of a file on this machine');
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new ConfigurationError(
      'INVALID_APP_URL',
      'plain HTTP is allowed only for loopback hosts',
    );
  }
  if (url.port === '0') {
    throw new ConfigurationError('INVALID_APP_URL', 'port 0 is not supported; pass a concrete port');
  }
  return { href: url.href, origin: url.origin, basePath: url.pathname };
}

function fileBase(url: URL): NormalizedBaseUrl {
  if (url.hostname !== '') {
    throw new ConfigurationError('INVALID_APP_URL', 'a file app URL names a file on this machine, with no host, such as file:///path/to/index.html');
  }
  const base: NormalizedBaseUrl = { href: url.href, origin: FILE_ORIGIN, basePath: url.pathname };
  if (fileScope(url, base) !== 'inside') {
    throw new ConfigurationError('INVALID_APP_URL', 'a file app URL names one file this machine can reach, not a directory, such as file:///path/to/index.html');
  }
  return base;
}

const FILE_ORIGIN = 'file://';

function isFileBase(base: NormalizedBaseUrl): boolean {
  return base.origin === FILE_ORIGIN;
}

function localFile(url: URL): string | undefined {
  try {
    return url.hostname === '' ? fileURLToPath(url) : undefined;
  } catch {
    return undefined;
  }
}

function realPath(file: string): string {
  let existing = file;
  let rest = '';
  for (;;) {
    try {
      return path.join(realpathSync(existing), rest);
    } catch (cause) {
      const parent = path.dirname(existing);
      const missing = cause instanceof Error && 'code' in cause && (cause.code === 'ENOENT' || cause.code === 'ENOTDIR');
      if (!missing || parent === existing) throw cause;
      rest = path.join(path.basename(existing), rest);
      existing = parent;
    }
  }
}

function fileScope(url: URL, base: NormalizedBaseUrl): 'inside' | 'directory' | 'outside' {
  const file = localFile(url);
  const appFile = localFile(new URL(base.href));
  if (file === undefined || appFile === undefined) return 'outside';
  try {
    const target = realPath(file);
    const relative = path.relative(realPath(path.dirname(appFile)), target);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return 'outside';
    const directory = relative === '' || url.pathname.endsWith('/') || statSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
    return directory ? 'directory' : 'inside';
  } catch {
    return 'outside';
  }
}

function fileScopeProblem(url: URL, base: NormalizedBaseUrl, what: string): string | undefined {
  const scope = fileScope(url, base);
  if (scope === 'outside') return `${what} stays in the directory of the app's file: file://${url.pathname} is outside it`;
  if (scope === 'directory') return `${what} opens a file, not a directory: file://${url.pathname}`;
  return undefined;
}

function withScheme(raw: string): string {
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(raw)) return raw;
  let probe: URL;
  try {
    probe = new URL(`https://${raw}`);
  } catch {
    return raw;
  }
  return `${isLoopbackHost(probe.hostname) ? 'http' : 'https'}://${raw}`;
}

export function printableUrl(url: string): string {
  const parsed = new URL(url);
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.href;
}

const withoutRootDot = (hostname: string): string => hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;

const URL_IN_TEXT = /[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"<>]+/gi;
const USERINFO_WITHOUT_SCHEME = /(^|[\s"'`(,=<:])\/\/[^\s"<>/?#]{1,2048}@/g;
const QUERY_OF_ROOTED_PATH = /((?:^|[\s"'`(,=<:])\.{0,2}\/[^\s"<>?#]{0,2048})([?#][\w%$~-][^\s"<>]*)/g;
const NAMED_QUERY_VALUE = /[?#][\w%$~-][\w%$.~+-]{0,255}(?:\[[\w%-]{0,255}\]){0,8}=[^\s"<>]*/g;
const TRAILING_PUNCTUATION_CHARS = new Set([')', ',', '.', ';', ':', '!', '?', "'", '`']);

function trailing(match: string): string {
  let end = match.length;
  while (end > 0 && TRAILING_PUNCTUATION_CHARS.has(match[end - 1]!)) end -= 1;
  return match.slice(end);
}

export function redactUrlsInText(text: string): string {
  return text
    .replace(URL_IN_TEXT, (match) => {
      const after = trailing(match);
      const raw = match.slice(0, match.length - after.length);
      const parsed = URL.parse(raw);
      if (parsed === null) return /[@?#]/.test(raw) ? `<redacted-url>${after}` : match;
      const printable = printableUrl(raw);
      return printable === parsed.href ? match : `${printable}${after}`;
    })
    .replace(USERINFO_WITHOUT_SCHEME, '$1//')
    .replace(QUERY_OF_ROOTED_PATH, (_match, route: string, query: string) => `${route}${trailing(query)}`)
    .replace(NAMED_QUERY_VALUE, trailing);
}

/**
 * Shared redaction rule for HTTP(S) URLs and custom-scheme deep links:
 * strips credentials, query strings, and fragments; keeps relative paths as
 * written unless they carry userinfo.
 */
export function navigationLabel(input: unknown, base?: string): string {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (base === undefined && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed) && /^\/?[^/?#]*@/.test(trimmed)) return '';
  const parsed = (base === undefined ? URL.parse(trimmed) : null) ?? URL.parse(trimmed, base ?? 'https://example.invalid/');
  if (parsed === null) return '';
  if (parsed.username !== '' || parsed.password !== '') {
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  }
  return trimmed.split(/[?#]/, 1)[0] ?? '';
}

export function isLoopbackHost(hostname: string): boolean {
  const host = withoutRootDot(hostname);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '[::1]') return true;
  if (/^127(\.\d{1,3}){3}$/.test(host)) return true;
  return false;
}

const NAVIGABLE_PROTOCOLS = new Set(['http:', 'https:']);

const BLANK_PAGE = 'about:blank';

/**
 * Resolves a navigation URL against the base and refuses every scheme but
 * http(s), except the exact `about:blank`. Returns the absolute URL string.
 * Any http(s) origin is admitted: a click can reach one just as well, so a
 * gate on typed navigation alone would guard nothing. The rule is an
 * allowlist because a browser wraps and nests schemes (`view-source:file:`,
 * `blob:`, `filesystem:`), and a list of forbidden ones misses the wrapper.
 *
 * `file:` passes only on a target whose app is itself a file, and only for
 * a file in that file's directory or below it, never a directory. The agent
 * names navigation URLs too, and a page can tell it to: without the bound, a
 * local page could have it open any file the user can read and then carry
 * what it read to an http(s) address.
 */
export function resolveNavigationUrl(input: string, base: NormalizedBaseUrl | undefined): { url: string } {
  let url: URL;
  try {
    url = new URL(input, base?.href);
  } catch {
    if (base === undefined && !URL.canParse(input)) {
      throw new ConfigurationError(
        'APP_URL_REQUIRED',
        `navigation to "${input}" needs a base URL from the engine handle`,
      );
    }
    throw new ConfigurationError('POLICY_DENIED', `malformed URL: ${input}`);
  }
  if (url.protocol === 'file:' && base !== undefined && isFileBase(base)) {
    const problem = fileScopeProblem(url, base, 'file navigation');
    if (problem !== undefined) throw new ConfigurationError('POLICY_DENIED', problem);
    return { url: url.href };
  }
  if (!NAVIGABLE_PROTOCOLS.has(url.protocol) && url.href !== BLANK_PAGE) {
    throw new ConfigurationError('POLICY_DENIED', `forbidden URL scheme: ${url.protocol}`);
  }
  return { url: url.href };
}

/**
 * The site a hostname belongs to: its registrable domain, approximated
 * without a public suffix list as the last two labels, or the last three
 * when the last is a two-letter country code and the one before it a short
 * second-level label (`example.co.uk`, `shop.com.au`). An IP literal or a
 * single-label host such as `localhost` is a site of its own. Where the
 * approximation errs it errs narrow, except on shared hosting suffixes such
 * as `vercel.app`, which it reads as one site.
 */
export function siteOf(hostname: string): string {
  const host = hostname.toLowerCase();
  if (host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const tld = labels[labels.length - 1]!;
  const second = labels[labels.length - 2]!;
  const keep = tld.length === 2 && second.length <= 3 ? 3 : 2;
  return labels.slice(-keep).join('.');
}

/**
 * True when a URL's host is on `site` as `siteOf` reads it: the rule for
 * which child frames an observation reads. An unparseable URL is off every
 * site.
 */
export function sameSite(url: string | URL, site: string): boolean {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url;
    return siteOf(parsed.hostname) === site;
  } catch {
    return false;
  }
}

/**
 * Compares a current URL to an expected string/regexp.
 * Relative expected strings resolve against the base URL; string comparison is
 * exact after WHATWG serialization; regexps test the complete serialized URL.
 * Anything else is `INVALID_ARGUMENT`, the `toTextPattern` rule.
 * `ignoreCase` is Playwright's: `true` compares a string case-insensitively
 * and adds the `i` flag to a regexp, `false` removes it.
 */
export function urlMatches(
  current: string,
  expected: string | RegExp,
  baseHref?: string,
  ignoreCase?: boolean,
): boolean {
  const pattern = withIgnoreCase(toTextPattern(expected), ignoreCase);
  if (pattern.kind === 'regexp') {
    return testPattern(pattern.source, pattern.flags, serializeForComparison(current));
  }
  let expectedUrl: URL;
  try {
    expectedUrl = new URL(pattern.value, baseHref);
  } catch {
    return false;
  }
  const actual = serializeForComparison(current);
  return ignoreCase === true
    ? actual.toLowerCase() === expectedUrl.href.toLowerCase()
    : actual === expectedUrl.href;
}

function serializeForComparison(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}


const MAX_VIDEO_URL_CHARS = 2048;

export function hostedVideoUrl(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    const parsed = new URL(url);
    const hosted = (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.host !== '';
    return hosted && parsed.href.length <= MAX_VIDEO_URL_CHARS ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}
