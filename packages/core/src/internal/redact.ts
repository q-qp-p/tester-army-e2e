import { StringDecoder } from 'node:string_decoder';
import { MIN_SECRET_LENGTH, secretLength } from '../config/secrets.ts';
import { escapeRegexpChar } from './regexp.ts';

export function createRedactor(
  secrets: Iterable<readonly [string, string]>,
): (text: string) => string {
  return compile([...secrets]).redact;
}

interface Compiled {
  readonly redact: (text: string) => string;
  readonly redactCut: (text: string) => string;
  readonly redactFragments: (text: string) => string;
  readonly pattern: RegExp | undefined;
  readonly knownMarkers: RegExp | undefined;
  readonly markers: readonly string[];
  readonly maxFormLength: number;
  readonly maxMarkerLength: number;
  readonly spansLines: boolean;
  readonly continuesStrings: boolean;
  readonly namesSpanLines: boolean;
}

const MARKER_OPEN = '<secret:';
const FRAGMENT_LENGTH = 8;
const MARKER_NAME = /^[A-Za-z0-9_.-]*$/;

function compile(values: readonly (readonly [string, string])[], wholeOnly: ReadonlySet<readonly [string, string]> = new Set()): Compiled {
  const entries = values.filter(([, value]) => value.length > 0).toSorted((a, b) => b[1].length - a[1].length);
  if (entries.length === 0) {
    return {
      redact: (text) => text,
      redactCut: (text) => text,
      redactFragments: (text) => text,
      pattern: undefined,
      knownMarkers: undefined,
      markers: [],
      maxFormLength: 0,
      maxMarkerLength: 0,
      spansLines: false,
      continuesStrings: false,
      namesSpanLines: false,
    };
  }
  const markers = entries.map(([name]) => `${MARKER_OPEN}${name}>`);
  const known = markerPattern(entries.map(([name]) => name));
  const patterns = entries.map(([, value]) => valuePattern(value));
  const pattern = valuesPattern(patterns.map(({ source }) => `(${source})`).join('|'));
  const rewrite = (text: string): string =>
    text.replace(pattern, (_occurrence: string, ...groups: unknown[]) => {
      for (let index = 0; index < markers.length; index += 1) {
        if (groups[index] !== undefined) return markers[index] ?? '';
      }
      return '';
    });
  const redact = (text: string): string =>
    text.includes(MARKER_OPEN)
      ? text.split(known).map((piece, index) => (index % 2 === 1 ? piece : rewrite(piece))).join('')
      : rewrite(text);
  const valueKeys = entries.map(([, value]) => readingKey(value).key);
  const leadingForms = entries.map(([, value], index) => {
    const key = valueKeys[index] ?? '';
    return secretLength(value.trim()) >= MIN_SECRET_LENGTH && key.trimStart() !== key ? [key, key.trimStart()] : [key];
  });
  const continuesStrings = entries.some(([, value]) => value.includes('\n'));
  const redactCut = (text: string): string => {
    const tail = text.includes(MARKER_OPEN) ? (text.split(known).at(-1) ?? '') : text;
    const read = continuesStrings ? continuationsJoined(tail) : { text: tail, at: (index: number) => index };
    const tailKey = readingKey(read.text);
    let cut = 0;
    let marker = '';
    leadingForms.forEach((forms, index) => {
      for (const value of forms) {
        const length = leadingPartAtEnd(tailKey.key, value, cutMinimum(value, wholeOnly.has(entries[index]!)));
        if (length > cut) {
          cut = length;
          marker = markers[index] ?? '';
        }
      }
    });
    if (cut === 0) return redact(text);
    let start = read.at(tailKey.at(tailKey.key.length - cut));
    pattern.lastIndex = 0;
    for (let match = pattern.exec(tail); match !== null && match.index < start; match = pattern.exec(tail)) {
      if (match.index + match[0].length > start) {
        start = match.index;
        break;
      }
    }
    return `${redact(text.slice(0, text.length - tail.length + start))}${marker}`;
  };
  const fragments = new Fragments(valueKeys, (index) => wholeOnly.has(entries[index]!));
  const redactPlainFragments = (text: string): string =>
    redact(text)
      .split(known)
      .map((piece, index) => (index % 2 === 1 ? piece : rewriteFragments(piece, fragments, markers)))
      .join('');
  const shortest = Math.min(FRAGMENT_LENGTH, ...entries.map(([, value]) => [...value.replace(/\s/g, '')].length));
  const redactFragments = (text: string): string => rewriteEncoded(redactPlainFragments(text), redactPlainFragments, known, shortest);
  return {
    redact,
    redactCut,
    redactFragments,
    pattern,
    knownMarkers: new RegExp(known.source, 'g'),
    markers,
    maxFormLength: Math.max(...patterns.map(({ maxLength }) => maxLength)),
    maxMarkerLength: Math.max(...markers.map((marker) => marker.length)),
    spansLines: entries.some(([, value]) => value.includes('\n') || /\s/.test(value.trim())),
    continuesStrings,
    namesSpanLines: entries.some(([name]) => name.includes('\n')),
  };
}

function valuesPattern(source: string): RegExp {
  try {
    const pattern = new RegExp(source, 'gi');
    pattern.test('');
    pattern.test('\u0100');
    pattern.lastIndex = 0;
    return pattern;
  } catch {
    throw new Error('the secret values are too long to redact: shorten the longest secret, or take it out of the run');
  }
}

function markerPattern(names: readonly string[]): RegExp {
  const alternatives = [...new Set(names)].map(literal).join('|');
  return new RegExp(`(<secret:(?:${alternatives})>)`);
}

interface Pattern {
  readonly source: string;
  readonly maxLength: number;
}

function valuePattern(value: string): Pattern {
  const trimmable = secretLength(value.trim()) >= MIN_SECRET_LENGTH;
  const pieces = value.split(/(\s+)/);
  return concat(
    pieces.map((piece, index) => {
      const run = index % 2 === 1;
      if (run && pieces[index - 1] !== '' && pieces[index + 1] !== '') return whitespaceRun(piece);
      const written = concat([...piece].map(character));
      return run && trimmable ? { source: `(?:${written.source})?`, maxLength: written.maxLength } : written;
    }),
  );
}

function whitespaceRun(run: string): Pattern {
  const spelled = [...new Set([' ', ...run])].flatMap(spellings).filter((spelling) => !/^\s$/.test(spelling));
  const one = alternation([{ source: '\\s', maxLength: 1 }, ...distinct(spelled).map(exact), ...(run.includes('\n') ? [INSPECT_LINE_BREAK] : [])]);
  const count = [...run].length;
  return { source: `${one.source}{1,${count}}`, maxLength: one.maxLength * count };
}

const INSPECT_INDENT_HELD = 130;

function inspectLineBreak(inJson: boolean): Pattern {
  const lineFeed = inJson ? String.raw`\\\\n` : String.raw`\\n`;
  const newLine = inJson ? String.raw`\\n` : String.raw`\n`;
  const quote = inJson ? String.raw`(?:'|\\"|` + '`)' : `['"\`]`;
  return {
    source: `${lineFeed}${quote} \\+${newLine} *${quote}`,
    maxLength: (inJson ? 11 : 7) + INSPECT_INDENT_HELD,
  };
}

function continuationsJoined(text: string): { readonly text: string; readonly at: (index: number) => number } {
  const pieces: string[] = [];
  const breaks: number[] = [];
  let from = 0;
  let length = 0;
  for (const match of text.matchAll(CONTINUATION)) {
    pieces.push(text.slice(from, match.index), '\n');
    length += match.index - from + 1;
    from = match.index + match[0].length;
    breaks.push(length, from);
  }
  if (breaks.length === 0) return { text, at: (index) => index };
  pieces.push(text.slice(from));
  return {
    text: pieces.join(''),
    at: (index) => {
      for (let pair = breaks.length - 2; pair >= 0; pair -= 2) {
        if (breaks[pair]! <= index) return breaks[pair + 1]! + index - breaks[pair]!;
      }
      return index;
    },
  };
}

const INSPECT_LINE_BREAK: Pattern = alternation([inspectLineBreak(false), inspectLineBreak(true)]);

const CONTINUATION = new RegExp(`${INSPECT_LINE_BREAK.source}|${String.raw`\\(?:n(?:['"` + '`' + String.raw`](?: \+?(?:\n *)?)?)?)?$`}`, 'g');

const CONTINUED_STRING = /(?:\\n['"`] \+\n|\\\\n(?:'|\\"|`) \+\\n)$/;
const CONTINUED_STRING_LENGTH = 10;

function heldFrom(text: string, budget: number): number {
  let index = text.length;
  while (index > 0 && budget > 0) {
    if (text[index - 1] !== ' ') {
      index -= 1;
      budget -= 1;
      continue;
    }
    let start = index - 1;
    while (start > 0 && text[start - 1] === ' ') start -= 1;
    const length = index - start;
    const continues = CONTINUED_STRING.test(text.slice(Math.max(0, start - CONTINUED_STRING_LENGTH), start));
    const cost = continues ? Math.min(length, INSPECT_INDENT_HELD) : length;
    if (cost > budget) return index - Math.min(budget, length);
    index = start;
    budget -= cost;
  }
  return index;
}

const CHARACTER_CACHE_LIMIT = 4096;
const characterPatterns = new Map<string, Pattern>();

function character(ch: string): Pattern {
  const kept = characterPatterns.get(ch);
  if (kept !== undefined) return kept;
  const forms = caseForms(ch);
  const single = forms.filter((form) => [...form].length === 1).flatMap(spellings);
  const expanded = forms
    .filter((form) => [...form].length > 1)
    .map((form) => concat([...form].map((part) => alternation(distinct(spellings(part)).map(exact)))));
  const pattern = alternation([...distinct(single).map(exact), ...expanded, ...(ch === '\n' ? [INSPECT_LINE_BREAK] : [])]);
  if (characterPatterns.size < CHARACTER_CACHE_LIMIT) characterPatterns.set(ch, pattern);
  return pattern;
}

function alternation(options: readonly Pattern[]): Pattern {
  if (options.length === 1) return options[0]!;
  const sorted = options.toSorted((a, b) => b.maxLength - a.maxLength);
  return {
    source: `(?:${sorted.map(({ source }) => source).join('|')})`,
    maxLength: sorted[0]?.maxLength ?? 0,
  };
}

function concat(parts: readonly Pattern[]): Pattern {
  return {
    source: parts.map(({ source }) => source).join(''),
    maxLength: parts.reduce((sum, { maxLength }) => sum + maxLength, 0),
  };
}

function exact(text: string): Pattern {
  return { source: literal(text), maxLength: text.length };
}

function distinct(texts: readonly string[]): string[] {
  const seen = new Set<string>();
  return texts.filter((spelling) => {
    const key = folded(spelling);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function folded(text: string): string {
  return text
    .split('')
    .map((unit) => {
      const upper = unit.toUpperCase();
      return upper.length === 1 && !(unit.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128) ? upper : unit;
    })
    .join('');
}

function caseKey(text: string): string {
  if (!/[\x80-\uffff]/.test(text)) return text.toLowerCase();
  return text
    .split(NON_ASCII_RUN)
    .map((piece, index) => {
      if (index % 2 === 0) return piece.toLowerCase();
      let out = '';
      for (const ch of piece) out += caseKeyOf(ch);
      return out;
    })
    .join('');
}

const NON_ASCII_RUN = /([\x80-\uffff]+)/;

interface ReadingKey {
  readonly key: string;
  readonly at: (index: number) => number;
}

const COLLAPSIBLE_RUN = /(?:\s\s|[^\S ])\s*/g;

function readingKey(text: string): ReadingKey {
  const cased = caseKey(text);
  const breaks: number[] = [];
  let removed = 0;
  const key = cased.replace(COLLAPSIBLE_RUN, (run: string, offset: number) => {
    removed += run.length - 1;
    breaks.push(offset + run.length - removed, offset + run.length);
    return ' ';
  });
  if (breaks.length === 0) return { key, at: (index) => index };
  const pairs = breaks.length / 2;
  return {
    key,
    at: (index) => {
      let low = -1;
      let high = pairs - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if ((breaks[2 * middle] ?? 0) <= index) low = middle;
        else high = middle - 1;
      }
      return low === -1 ? index : (breaks[2 * low + 1] ?? 0) + index - (breaks[2 * low] ?? 0);
    },
  };
}

const caseKeys = new Map<string, string>();

function caseKeyOf(ch: string): string {
  const kept = caseKeys.get(ch);
  if (kept !== undefined) return kept;
  const upper = sameLength(ch.toUpperCase(), ch);
  const lower = upper.toLowerCase();
  const key = lower.length === ch.length ? lower : sameLength(upper.toLocaleLowerCase('tr'), upper);
  if (caseKeys.size < CHARACTER_CACHE_LIMIT) caseKeys.set(ch, key);
  return key;
}

function sameLength(mapped: string, original: string): string {
  return mapped.length === original.length ? mapped : original;
}

const CASE_LOCALES = ['tr', 'az', 'lt'];

function caseForms(ch: string): string[] {
  return [
    ...new Set([
      ch,
      ch.toUpperCase(),
      ch.toLowerCase(),
      ...CASE_LOCALES.flatMap((locale) => [ch.toLocaleUpperCase(locale), ch.toLocaleLowerCase(locale)]),
    ]),
  ];
}

const NAMED_REFERENCES: Readonly<Record<string, readonly string[]>> = {
  '&': ['&amp;'],
  '<': ['&lt;'],
  '>': ['&gt;'],
  '"': ['&quot;'],
  "'": ['&apos;'],
};

function spellings(ch: string): string[] {
  if (/^[A-Za-z0-9]$/.test(ch)) return [ch];
  const inJson = [JSON.stringify(ch).slice(1, -1), unicodeEscape(ch), ...(ch === '/' ? ['\\/'] : []), ...inspectEscape(ch)];
  const codePoint = ch.codePointAt(0) ?? 0;
  const decimal = String(codePoint);
  return [
    ...new Set([
      ch,
      ...inJson,
      ...inJson.map((form) => JSON.stringify(form).slice(1, -1)),
      ...(NAMED_REFERENCES[ch] ?? []),
      `&#${decimal};`,
      `&#${decimal.padStart(3, '0')};`,
      `&#x${codePoint.toString(16)};`,
      [...Buffer.from(ch, 'utf8')].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join(''),
      ...(ch === ' ' ? ['+'] : []),
      ...(ch === '"' ? ['""'] : []),
    ]),
  ];
}

function inspectEscape(ch: string): string[] {
  if (ch === "'") return ["\\'"];
  const code = ch.charCodeAt(0);
  const control = ch.length === 1 && (code < 0x20 || (code >= 0x7f && code <= 0x9f));
  return control ? [`\\x${code.toString(16).padStart(2, '0')}`] : [];
}

function unicodeEscape(ch: string): string {
  const units = Array.from({ length: ch.length }, (_, index) => ch.charCodeAt(index));
  return units.map((unit) => `\\u${unit.toString(16).padStart(4, '0')}`).join('');
}

function cutMinimum(value: string, wholeOnly: boolean): number {
  const half = Math.ceil(value.length / 2);
  return wholeOnly ? Math.max(FRAGMENT_LENGTH * 2, half) : Math.min(FRAGMENT_LENGTH, half);
}

function leadingPartAtEnd(text: string, value: string, minimum: number): number {
  for (let length = Math.min(text.length, value.length - 1); length >= minimum; length -= 1) {
    if (text.endsWith(value.slice(0, length))) return length;
  }
  return 0;
}

const WINDOW_HASH_BASE = 31;
const WINDOW_HASH_LEAD = Array.from({ length: FRAGMENT_LENGTH - 1 }).reduce<number>((power) => Math.imul(power, WINDOW_HASH_BASE), 1);
const WINDOW_FILTER_BITS = 16;

function windowHash(key: string, start: number): number {
  let hash = 0;
  for (let index = start; index < start + FRAGMENT_LENGTH; index += 1) hash = (Math.imul(hash, WINDOW_HASH_BASE) + key.charCodeAt(index)) | 0;
  return hash;
}

class Fragments {
  private readonly owners = new Map<string, number>();
  private readonly filter = new Uint32Array(2 ** (WINDOW_FILTER_BITS - 5));

  constructor(values: readonly string[], wholeOnly: (index: number) => boolean) {
    values.forEach((value, index) => {
      if (wholeOnly(index)) return;
      for (let start = 0; start + FRAGMENT_LENGTH <= value.length; start += 1) {
        const run = value.slice(start, start + FRAGMENT_LENGTH);
        if (this.owners.has(run)) continue;
        this.owners.set(run, index);
        const slot = filterSlot(windowHash(value, start));
        this.filter[slot >>> 5]! |= 1 << (slot & 31);
      }
    });
  }

  get empty(): boolean {
    return this.owners.size === 0;
  }

  ownerAt(key: string, start: number): number | undefined {
    return this.passes(windowHash(key, start)) ? this.owners.get(key.slice(start, start + FRAGMENT_LENGTH)) : undefined;
  }

  next(key: string, from: number): number {
    const last = key.length - FRAGMENT_LENGTH;
    if (from > last) return -1;
    let hash = windowHash(key, from);
    for (let start = from; ; start += 1) {
      if (this.passes(hash) && this.owners.has(key.slice(start, start + FRAGMENT_LENGTH))) return start;
      if (start === last) return -1;
      hash = (Math.imul(hash - Math.imul(key.charCodeAt(start), WINDOW_HASH_LEAD), WINDOW_HASH_BASE) + key.charCodeAt(start + FRAGMENT_LENGTH)) | 0;
    }
  }

  private passes(hash: number): boolean {
    const slot = filterSlot(hash);
    return (this.filter[slot >>> 5]! & (1 << (slot & 31))) !== 0;
  }
}

function filterSlot(hash: number): number {
  return Math.imul(hash, 0x9e3779b1) >>> (32 - WINDOW_FILTER_BITS);
}

function rewriteFragments(text: string, fragments: Fragments, markers: readonly string[]): string {
  if (fragments.empty || text.length < FRAGMENT_LENGTH) return text;
  const { key, at } = readingKey(text);
  let out = '';
  let kept = 0;
  for (let start = fragments.next(key, 0); start !== -1; ) {
    const owner = fragments.ownerAt(key, start)!;
    let end = start + FRAGMENT_LENGTH;
    while (end < key.length && fragments.ownerAt(key, end + 1 - FRAGMENT_LENGTH) !== undefined) end += 1;
    const from = key.charCodeAt(start) === 0x20 ? start + 1 : start;
    const to = key.charCodeAt(end - 1) === 0x20 ? end - 1 : end;
    out += `${text.slice(kept, at(from))}${markers[owner] ?? ''}`;
    kept = at(to);
    start = fragments.next(key, to);
  }
  return out + text.slice(kept);
}

const ENCODED_RUN = /[A-Za-z0-9+/_-]{8,}={0,2}/g;

function rewriteEncoded(text: string, redactDecoded: (text: string) => string, known: RegExp, shortest: number): string {
  const decoded = new Map<string, string>();
  const rewrite = (run: string): string => {
    let out = decoded.get(run);
    if (out === undefined) {
      out = encodedMarker(run, redactDecoded, known, shortest) ?? run;
      decoded.set(run, out);
    }
    return out;
  };
  return text
    .split(known)
    .map((piece, index) => (index % 2 === 1 ? piece : piece.replace(ENCODED_RUN, rewrite)))
    .join('');
}

function encodedMarker(run: string, redactDecoded: (text: string) => string, known: RegExp, shortest: number): string | undefined {
  const base64 = run.replaceAll('-', '+').replaceAll('_', '/');
  for (const offset of [0, 1, 2, 3]) {
    if (((base64.length - offset) * 3) / 4 < shortest) break;
    const pieces = Buffer.from(base64.slice(offset), 'base64').toString('utf8').split(known);
    for (const piece of pieces.filter((_, index) => index % 2 === 0)) {
      const marker = known.exec(redactDecoded(piece))?.[1];
      if (marker !== undefined) return marker;
    }
  }
  return undefined;
}

function literal(text: string): string {
  return [...text].map(escapeRegexpChar).join('');
}

function unfinishedMarkerBefore(text: string, cut: number, lineStart: number, spans: readonly number[], markers: readonly string[], maxMarkerLength: number): number {
  for (let open = text.indexOf('<', Math.max(lineStart, text.length - maxMarkerLength + 1)); open !== -1 && open < cut; open = text.indexOf('<', open + 1)) {
    if (!insideSpan(spans, open) && startsKnownMarker(text.slice(open), markers)) return open;
  }
  const open = text.lastIndexOf('<', cut - 1);
  if (open < lineStart || cut - open >= maxMarkerLength || insideSpan(spans, open)) return cut;
  const head = text.slice(open + 1, Math.min(cut, open + MARKER_OPEN.length));
  if (!MARKER_OPEN.startsWith(`<${head}`)) return cut;
  return MARKER_NAME.test(text.slice(open + MARKER_OPEN.length, cut)) ? open : cut;
}

const NO_SPANS: readonly number[] = [];

function insideSpan(spans: readonly number[], at: number): boolean {
  for (let index = 0; index < spans.length; index += 2) {
    if (spans[index]! < at && at < spans[index + 1]!) return true;
  }
  return false;
}

function startsKnownMarker(head: string, markers: readonly string[]): boolean {
  for (const marker of markers) {
    if (marker.length > head.length && marker.startsWith(head)) return true;
  }
  return false;
}

/** An append-only list of secret names and values. */
export type SecretList = readonly (readonly [string, string])[];

/** Values a ledger redacts without holding them; see `SecretLedger`. */
export interface SecretsBeside {
  /** Moves whenever `values` or `providerKeys` would return a different set. */
  readonly revision: number;
  values(): SecretList;
  /**
   * The keys the run's model providers and agents sign in with. These
   * match whole values only, including when the runner scans a download.
   */
  providerKeys(): SecretList;
}

const NOTHING_BESIDE: SecretsBeside = { revision: 0, values: () => [], providerKeys: () => [] };

/**
 * The attempt's registered secret values and their redactor, in one owner.
 *
 * Static credential passwords are known up front; a provider-backed value
 * exists only once the resolver produces it at fill time. Registration
 * invalidates the memoized redactor, so every consumer holding `redact` sees
 * a value the moment it exists — liveness is structural, not a comment on a
 * shared map.
 */
export class SecretLedger {
  private readonly values: [string, string][] = [];
  private compiled: Compiled | undefined;
  private besideRevision = -1;

  /**
   * `beside` names values the ledger redacts and does not hold: what other
   * owners in the process share (`run/secrecy.ts`). They are read again
   * whenever its revision moves, so a value is redacted from the moment it is
   * shared and no longer once its owner is gone. `entries` stays the
   * ledger's own.
   */
  constructor(
    initial: Iterable<readonly [string, string]> = [],
    private readonly beside: SecretsBeside = NOTHING_BESIDE,
  ) {
    for (const [name, value] of initial) this.register(name, value);
  }

  /** Registers one resolved value, and says whether it was new; earlier values for the name keep redacting. */
  register(name: string, value: string): boolean {
    if (this.values.some(([n, v]) => n === name && v === value)) return false;
    this.values.push([name, value]);
    this.compiled = undefined;
    return true;
  }

  /** Whether this ledger or a session beside it holds an app secret value. */
  get hasAppSecrets(): boolean {
    return this.values.some(([, value]) => value.length > 0) ||
      this.beside.values().some(([, value]) => value.length > 0);
  }

  /** Whether the ledger redacts anything at all: its own values, the ones beside it, or a provider key. */
  get redactsAnything(): boolean {
    return this.compile().pattern !== undefined;
  }

  /** Checks the literal output, including text inside known markers that redact deliberately skips. */
  containsSecret(text: string): boolean {
    const { pattern } = this.compile();
    return pattern !== undefined && text.search(pattern) !== -1;
  }

  /** Bound so it can be handed out as a plain function. */
  readonly redact = (text: string): string => this.compile().redact(text);

  /** Every registered name and value, in registration order. */
  entries(): readonly (readonly [string, string])[] {
    return this.values.map(([name, value]) => [name, value] as const);
  }

  /**
   * `redact` for text cut short at a length limit, as an engine cuts an
   * observed name or text: a value the cut stopped partway through leaves
   * its leading part at the end, which no whole-value match sees, so the
   * longest such part becomes that value's marker too, down to
   * `FRAGMENT_LENGTH` characters, or half of a value shorter than twice that.
   * A cut is one position, so a boundary this short seldom matches plain text
   * by chance. Matched as the value is written, in any case (`caseKey`), as
   * a CSS `text-transform` shows it, and with every whitespace run on both
   * sides read as one space (`readingKey`) and the value's leading whitespace
   * dropped where whole-value matching trims it (`valuePattern`), as an
   * engine that collapses text before cutting it shows it: the cut falls on
   * text as the engine read it, before any serializer spells it. A case
   * mapping that changes length (`ß` to `SS`) is not followed. The part is found before whole values are
   * rewritten, so a value that starts with another registered value is not
   * half rewritten as the shorter one, and an occurrence running into the
   * part joins its marker. Bound like `redact`.
   */
  readonly redactCut = (text: string): string => this.compile().redactCut(text);

  /**
   * `redact` that also rewrites every fragment of a value: a run of at least
   * `FRAGMENT_LENGTH` consecutive characters of one, anywhere in the text,
   * becomes its marker. For text where a value shows only in part, which
   * whole-value matching misses: a text download the runner keeps as the app
   * wrote it, or what a test filter sends to a model, such as a diff whose
   * line prefixes split a multi-line value.
   * Matched in any case and with whitespace runs collapsed, like `redactCut`. A
   * base64 or base64url run that decodes to text holding a value or a
   * fragment is rewritten whole (a basic-auth header the engine sent). Bound
   * like `redact`.
   */
  readonly redactFragments = (text: string): string => this.compile().redactFragments(text);

  /** The most text one registered value can match in any spelling; a piece shorter than this holds at most part of one occurrence. */
  get maxFormLength(): number {
    return this.compile().maxFormLength;
  }

  /** Whether an occurrence of a value can run across a line break; when none can, no value is split by cutting text at one. */
  get spansLines(): boolean {
    return this.compile().spansLines;
  }

  /**
   * Where text read from partway into a stream stops being in reach of an
   * occurrence that began before it: `budget` characters in, read forward
   * the way `holdFrom` reads back. With a value that holds a line feed, the
   * indentation of a string `util.inspect` continued costs at most
   * `INSPECT_INDENT_HELD` as `maxFormLength` counts it, so a deeper run moves
   * the point on, and spaces the text opens with cost nothing, since how
   * deep their run began is unseen. Past the end of `text`, what budget is
   * left still counts.
   */
  reachFrom(text: string, budget: number): number {
    if (!this.compile().continuesStrings) return budget;
    let index = 0;
    let left = budget;
    while (index < text.length && left > 0) {
      if (text[index] !== ' ') {
        index += 1;
        left -= 1;
        continue;
      }
      let end = index + 1;
      while (end < text.length && text[end] === ' ') end += 1;
      if (index === 0) {
        index = end;
        continue;
      }
      const continues = index < CONTINUED_STRING_LENGTH || CONTINUED_STRING.test(text.slice(Math.max(0, index - CONTINUED_STRING_LENGTH), index));
      const cost = continues ? Math.min(end - index, INSPECT_INDENT_HELD) : end - index;
      if (cost > left) return index + left;
      index = end;
      left -= cost;
    }
    return index + left;
  }

  /**
   * Where `text` must be held back while more may follow: the index from
   * which a later piece could complete an occurrence or a marker, chosen so
   * that each side redacts on its own to what the whole text does.
   *
   * 1. The last `maxFormLength - 1` characters, or only the unfinished last
   *    line when no value spans lines. A known name holding a line break
   *    keeps the line only while no `<` close enough before it could open a
   *    marker that runs across it.
   * 2. The complete known markers from there on, as `redact` picks them: one
   *    the cut falls inside moves the cut to its start.
   * 3. A marker the text ends partway through moves the cut to its `<`, so a
   *    marker split across pieces is never rewritten inside (see
   *    `unfinishedMarkerBefore`).
   * 4. The one occurrence of a value `redact` would rewrite across the cut
   *    moves it to the occurrence's start. Like `redact`, the search reads
   *    only the piece between the markers around the cut, so a match that
   *    runs out of a marker (a value starting with `>`) is never one.
   *
   * The marker moves come first: the other way round the cut could land
   * inside an occurrence holding a `<`. Occurrences never overlap, so each
   * move is one, and what is held stays under twice `maxFormLength` plus a
   * marker, and with a value that holds a line feed, the indentation of a
   * continued string past what `heldFrom` counts of it. No occurrence holds a line break unless a value spans lines, so
   * none runs across a cut that follows one: a stream of finished lines is
   * searched once, by `redact`.
   */
  holdFrom(text: string): number {
    const { pattern, knownMarkers, markers, spansLines, continuesStrings, namesSpanLines, maxFormLength, maxMarkerLength } = this.compile();
    if (pattern === undefined || knownMarkers === undefined) return text.length;
    let lineStart = spansLines ? 0 : text.lastIndexOf('\n') + 1;
    const openBeforeLine = namesSpanLines && lineStart > 0 ? text.lastIndexOf('<', lineStart - 1) : -1;
    if (openBeforeLine !== -1 && lineStart - openBeforeLine < maxMarkerLength) lineStart = 0;
    let cut = Math.max(lineStart, continuesStrings ? heldFrom(text, maxFormLength - 1) : text.length - (maxFormLength - 1));
    let spans: readonly number[] = NO_SPANS;
    if (text.includes(MARKER_OPEN, lineStart)) {
      const found: number[] = [];
      spans = found;
      knownMarkers.lastIndex = lineStart;
      for (let marker = knownMarkers.exec(text); marker !== null; marker = knownMarkers.exec(text)) {
        const end = marker.index + marker[0].length;
        if (marker.index < cut && cut < end) cut = marker.index;
        found.push(marker.index, end);
      }
    }
    cut = unfinishedMarkerBefore(text, cut, lineStart, spans, markers, maxMarkerLength);
    if (cut === 0 || cut === text.length || cut === lineStart) return cut;
    let from = lineStart;
    let to = text.length;
    for (let index = 0; index < spans.length; index += 2) {
      if (spans[index + 1]! <= cut) {from = spans[index + 1]!;}
      else if (spans[index]! >= cut) {
        to = spans[index]!;
        break;
      }
    }
    const piece = to === text.length ? text : text.slice(0, to);
    pattern.lastIndex = from;
    for (let match = pattern.exec(piece); match !== null && match.index < cut; match = pattern.exec(piece)) {
      if (match.index + match[0].length > cut) return match.index;
    }
    return cut;
  }

  private compile(): Compiled {
    this.sync();
    const keys = this.beside.providerKeys();
    this.compiled ??= compile([...this.appValues(), ...keys], new Set(keys));
    return this.compiled;
  }

  private sync(): void {
    const { revision } = this.beside;
    if (revision === this.besideRevision) return;
    this.besideRevision = revision;
    this.compiled = undefined;
  }

  private appValues(): SecretList {
    const all = new Map<string, readonly [string, string]>();
    for (const entry of [...this.values, ...this.beside.values()]) all.set(`${entry[0]}\0${entry[1]}`, entry);
    return [...all.values()];
  }
}

export class StreamRedactor {
  private readonly decoder = new StringDecoder('utf8');
  private held = '';

  constructor(private readonly ledger: SecretLedger) {}

  push(chunk: string | Uint8Array): string {
    if (chunk.length === 0) return '';
    const text = this.held + (typeof chunk === 'string' ? this.decoder.end() + chunk : this.decoder.write(chunk));
    const cut = this.ledger.holdFrom(text);
    this.held = text.slice(cut);
    return this.ledger.redact(text.slice(0, cut));
  }

  flush(): string {
    const text = this.held + this.decoder.end();
    this.held = '';
    return this.ledger.redact(text);
  }

  flushCut(): string {
    const text = this.held + this.decoder.end();
    this.held = '';
    return this.ledger.redactCut(text);
  }
}
