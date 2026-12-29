import { TestError, type TextPattern } from '@e2e-dev/core/engine';

const UNRESOLVED_GLOB_SCHEMES = ['about:', 'data:', 'chrome:', 'edge:', 'file:'];
const SCHEME_AND_PORT = /^((?:[a-z0-9+.*-]|\{[a-z0-9+.*,-]*\})+:)(\/\/[^/?#]*?):(\d+)(?=[/?#]|$)/i;
const DEFAULT_PORT_SCHEMES = new Map([[80, '(?:http|ws)'], [443, '(?:https|wss)'], [21, 'ftp']]);

/** A URL pattern compiled once against the base URL. */
interface UrlPattern {
  /** Whether a URL matches the pattern. */
  readonly matches: (url: string) => boolean;
  /** The pattern as a failed wait prints it: a string resolved against the base, a RegExp as written. */
  readonly label: string;
}

/**
 * Compiles a `waitForURL`, `route`, `unroute`, `waitForResponse`, or `waitForRequest`
 * string pattern in Playwright's URL glob grammar. The empty string matches
 * any URL, and a RegExp tests the full URL. A string with no `*`, `{`,
 * `}`, or `\` matches the one URL it resolves to. `base` is read only for a
 * string that needs it, so a target with no app URL takes every other pattern.
 * A glob that nests a `{` or leaves one unmatched is `INVALID_ARGUMENT` here,
 * before it is resolved or anything is matched.
 */
export function urlPattern(expected: TextPattern, base: () => string): UrlPattern {
  if (expected.kind === 'regexp') {
    return {
      matches: (url) => new RegExp(expected.source, expected.flags).test(serialized(url)),
      label: String(new RegExp(expected.source, expected.flags)),
    };
  }
  if (expected.value === '') return { matches: () => true, label: '' };
  urlGlobSource(expected.value);
  if (!/[*{}\\]/.test(expected.value)) {
    const baseHref = baseFor(expected.value, base);
    const parsed = URL.parse(expected.value, baseHref);
    const exact = parsed?.href ?? expected.value;
    if (parsed !== null) parsed.pathname = parsed.pathname.replaceAll('|', '%7C');
    const spellings = new Set([exact, parsed?.href ?? exact]);
    return { matches: (url) => spellings.has(serialized(url)), label: exact };
  }
  const { glob, pattern } = resolveUrlPattern(expected.value, base);
  return { matches: (url) => pattern.test(serialized(url)), label: glob };
}

function resolveUrlPattern(input: string, base: () => string): { glob: string; pattern: RegExp } {
  const glob = resolveUrlGlob(input, base);
  try {
    return { glob, pattern: new RegExp(urlGlobSource(glob)) };
  } catch (error) {
    if (!(error instanceof TestError)) throw error;
    const preserved = resolveUrlGlob(input, base, true);
    return { glob: preserved, pattern: new RegExp(urlGlobSource(preserved)) };
  }
}

function inSchemePlace(segment: string): boolean {
  return segment.endsWith(':') && !/[?#]/.test(segment);
}

function isSchemePattern(segment: string): boolean {
  return segment.includes('*') || segment.includes('{');
}

function serialized(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

function escapeRegexpChar(ch: string): string {
  return /[a-zA-Z0-9_-]/.test(ch) ? ch : `\\${ch}`;
}

const URL_PATH = /[a-z][a-z0-9+.-]*:(?:\/\/[^/?#]*\/|\/(?!\/))[^?#]*/.source;
const URL_QUERY = /[^?#]*\?[^#]*/.source;
const URL_FRAGMENT = /[^#]*#[\s\S]*/.source;
const SPECIAL_QUERY = /(?:https?|wss?|ftp|file):[^?#]*\?[^#]*/.source;

function encodedLiteral(character: string, component: string): string {
  const encoded = character === "'" ? '%27' : encodeURIComponent(character);
  return `(?:${escapeRegexpChar(character)}|(?=${encoded})(?<=^(?:${component}))${encoded})`;
}

const PATH_QUERY_FRAGMENT = [URL_PATH, URL_QUERY, URL_FRAGMENT].join('|');
const ENCODED_LITERALS = new Map([
  ["'", encodedLiteral("'", SPECIAL_QUERY)],
  ['`', encodedLiteral('`', [URL_PATH, URL_FRAGMENT].join('|'))],
  ['"', encodedLiteral('"', PATH_QUERY_FRAGMENT)],
  ['<', encodedLiteral('<', PATH_QUERY_FRAGMENT)],
  ['>', encodedLiteral('>', PATH_QUERY_FRAGMENT)],
  ['^', encodedLiteral('^', URL_PATH)],
  ['{', encodedLiteral('{', URL_PATH)],
  ['}', encodedLiteral('}', URL_PATH)],
  ['|', encodedLiteral('|', URL_PATH)],
]);

function literalSource(ch: string): string {
  const spelling = ENCODED_LITERALS.get(ch);
  if (spelling !== undefined) return spelling;
  if (/^[\x21-\x7e]$/.test(ch)) return escapeRegexpChar(ch);
  let encoded: string;
  try {
    encoded = encodeURIComponent(ch);
  } catch {
    return escapeRegexpChar(ch);
  }
  return [...encoded].map(escapeRegexpChar).join('');
}

function baseFor(glob: string, base: () => string): string | undefined {
  const first = glob.split('/', 1)[0]!;
  const noAuthority = /^(?:https?|wss?|ftp):(?!\/\/)/i.test(glob)
    || (inSchemePlace(first) && isSchemePattern(first) && !glob.startsWith(`${first}//`));
  if (noAuthority) {
    try {
      return base();
    } catch {
      return undefined;
    }
  }
  const scheme = inSchemePlace(first) && (/^[a-z][a-z0-9+.-]*:$/i.test(first) || isSchemePattern(first));
  return scheme || URL.canParse(glob) ? undefined : base();
}

const COMPONENT_PUNCTUATION = /['`"<>^]/g;

function authoritySegment(segments: readonly string[], baseHref: string | undefined, tag: string): number {
  // oxlint-disable-next-line no-control-regex -- the URL parser strips these characters at the start of its input
  const first = segments[0]!.replace(/^[\x00-\x20]+|[\t\n\r]/g, '');
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(first)?.[0] ?? '';
  const index = segments.findIndex((segment, segmentIndex) => segmentIndex === 0 ? first !== scheme : segment.replace(/[\t\n\r]/g, '') !== '');
  if (index < 0 || segments[index]!.search(COMPONENT_PUNCTUATION) < 0) return -1;
  const prefix = index === 0 ? scheme : `${segments.slice(0, index).join('/')}/`;
  const host = `${tag}authority`;
  return URL.parse(prefix + host, baseHref)?.hostname === host ? index : -1;
}

function resolveUrlGlob(glob: string, base: () => string, preserveDotSegments = false): string {
  if (glob.startsWith('*')) return glob;
  const baseHref = baseFor(glob, base);
  if (UNRESOLVED_GLOB_SCHEMES.some((scheme) => glob.startsWith(scheme))) return glob;
  // oxlint-disable-next-line no-control-regex -- the URL parser strips control characters before glob placeholders can hide them
  const segments = glob.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '').replace(/[\t\n\r]/g, '').split('/');
  const first = segments[0]!;
  const schemeGlob = inSchemePlace(first) && isSchemePattern(first) ? first.toLowerCase() : undefined;
  if (schemeGlob !== undefined) {
    segments[0] = Number(SCHEME_AND_PORT.exec(glob)?.[3]) === 80 ? 'https:' : 'http:';
  }
  const normalizedGlob = URL.parse(segments.join('/'), baseHref)?.href;
  const normalizedBase = baseHref === undefined ? undefined : URL.parse(baseHref)?.href;
  let tag = '$_';
  while ([glob, baseHref, normalizedGlob, normalizedBase].some((input) => input?.includes(tag))) tag += '_';
  const authority = authoritySegment(segments, baseHref, tag);
  const originals = new Map<string, string>();
  const hold = (original: string): string => {
    if (original === '') return '';
    const placeholder = `${tag}${originals.size}z`;
    originals.set(placeholder, original);
    return placeholder;
  };
  const relative = segments.map((segment, index) => {
    if (index === 0 && inSchemePlace(segment)) return segment;
    const end = segment.search(/[?#]/);
    const prefix = end === -1 ? segment : segment.slice(0, end);
    const suffix = end === -1 ? '' : segment[end]! + hold(segment.slice(end + 1));
    if (/[*{}\\]/.test(prefix)) return hold(prefix) + suffix;
    if (preserveDotSegments && /^(?:\.|%2e){1,2}$/i.test(prefix)) return hold(prefix) + suffix;
    if (index === authority) return prefix + suffix;
    return prefix.replace(COMPONENT_PUNCTUATION, hold) + suffix;
  }).join('/');
  const url = URL.parse(relative, baseHref);
  if (url === null) return glob;
  const href = url.href.replace(/^(\w[\w+.-]*:\/\/)([^/?#]*)/i, (_match, scheme: string, host: string) =>
    scheme + host.replace(/[*{}]/g, '\\$&'));
  const resolved = href.replace(new RegExp(`\\${tag}[0-9]+z`, 'g'), (placeholder) => {
    const original = originals.get(placeholder);
    if (original === undefined) return placeholder;
    return url.origin.includes(placeholder) ? original.toLowerCase() : original;
  });
  return schemeGlob === undefined ? resolved : schemeGlob + resolved.slice(url.protocol.length);
}

function portSource(port: string): string {
  const scheme = DEFAULT_PORT_SCHEMES.get(Number(port));
  return scheme === undefined ? `:${port}` : `:${port}|(?=/)(?<!:\\d+)(?<=^${scheme}://[^/?#]+)`;
}

function urlGlobSource(glob: string): string {
  const invalid = (problem: string): TestError =>
    new TestError('INVALID_ARGUMENT', `URL glob ${JSON.stringify(glob)} ${problem}`);
  const charAt = (index: number): string => String.fromCodePoint(glob.codePointAt(index)!);
  let source = '^';
  let inGroup = false;
  for (let i = 0; i < glob.length; i += 1) {
    const ch = charAt(i);
    if (ch === '\\' && i + 1 < glob.length) {
      const next = charAt(i + 1);
      source += literalSource(next);
      i += next.length;
      continue;
    }
    if (ch === ':') {
      const port = /^:(?:\d+|\{\d+(?:,\d+)*\})(?=[/?#,}]|$)/.exec(glob.slice(i))?.[0];
      if (port !== undefined && !(inGroup && port.startsWith(':{'))) {
        source += `(?:${port.match(/\d+/g)!.map(portSource).join('|')})`;
        i += port.length - 1;
        continue;
      }
    }
    if (ch === '*') {
      const before = glob[i - 1];
      let stars = 1;
      while (glob[i + 1] === '*') {
        stars += 1;
        i += 1;
      }
      if (stars === 1) {
        source += '([^/]*)';
      } else if (glob[i + 1] === '/') {
        source += before === '/' ? '((.+/)|)' : '(.*/)';
        i += 1;
      } else {
        source += '(.*)';
      }
      continue;
    }
    if (ch === '{') {
      if (inGroup) throw invalid("nests a '{'");
      inGroup = true;
      source += '(';
    } else if (ch === '}') {
      if (!inGroup) throw invalid("has an unmatched '}'");
      inGroup = false;
      source += ')';
    } else if (ch === ',' && inGroup) {
      source += '|';
    } else {
      source += literalSource(ch);
    }
    i += ch.length - 1;
  }
  if (inGroup) throw invalid("has an unmatched '{'");
  return `${source}$`;
}
