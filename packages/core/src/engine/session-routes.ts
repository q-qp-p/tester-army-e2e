import { navigationLabel } from '../internal/urls.ts';
import { timestamp } from '../internal/ids.ts';
import { obj } from '../internal/objects.ts';
import { bound } from '../internal/text.ts';
import { FIRST_SCREEN } from './contract.ts';
import type { LogLocation } from '../types.ts';
import type { EngineEvent, EngineLogOrigin } from './index.ts';
import type { AppEvent, AppLogEntry, AppLogRoute, AppNetworkEvent, DownloadRoute, EnvironmentFacts } from './surface.ts';

export const APP_LOG_LIMITS = { errorsAndWarnings: 200, info: 100 } as const;
export const NETWORK_LOG_LIMITS = {
  errors: 100,
  info: 150,
  perStep: 30,
  errorBodyChars: 1_024,
  errorBodyBudgetChars: 32_768,
} as const;
const WAITING_LIMITS = {
  errors: 500,
  consoleErrorsAndWarnings: 500,
  consoleInfoAndDebug: 500,
  traceOnly: 500,
  other: 500,
  navigation: 50,
  networkErrors: APP_LOG_LIMITS.errorsAndWarnings,
  networkInfo: NETWORK_LOG_LIMITS.info,
} as const;
const MAX_APP_LOG_FIELD_CHARS = 65_536;
const MAX_WAITING_DOWNLOADS = 50;
const APP_LOG_LEVELS: ReadonlySet<unknown> = new Set(['error', 'warning', 'info']);
const CONSOLE_LEVELS: ReadonlySet<unknown> = new Set(['error', 'warning', 'info', 'debug']);

export function isNetworkErrorOrWarning(event: Pick<AppNetworkEvent, 'status' | 'error'>): boolean {
  return event.error !== undefined || (event.status ?? 0) >= 400;
}

function waitingBuffer(event: AppEvent): keyof typeof WAITING_LIMITS {
  if (event.kind === 'navigation') return 'navigation';
  if (event.kind === 'network') return isNetworkErrorOrWarning(event.network) ? 'networkErrors' : 'networkInfo';
  const { entry } = event;
  if (entry.traceOnly === true) return 'traceOnly';
  if (entry.source === 'error') return 'errors';
  if (entry.source !== 'console') return 'other';
  return entry.level === 'info' || entry.level === 'debug' ? 'consoleInfoAndDebug' : 'consoleErrorsAndWarnings';
}

export function createAppLogRoute(): AppLogRoute {
  let sink: ((event: AppEvent, at: string) => void) | undefined;
  let traceOnly = false;
  let sequence = 0;
  const waiting: Record<keyof typeof WAITING_LIMITS, { event: AppEvent; at: string; sequence: number }[]> = {
    errors: [],
    consoleErrorsAndWarnings: [],
    consoleInfoAndDebug: [],
    traceOnly: [],
    other: [],
    navigation: [],
    networkErrors: [],
    networkInfo: [],
  };
  const pass = (event: AppEvent): void => {
    if (sink !== undefined) {
      sink(event, timestamp());
      return;
    }
    const kind = waitingBuffer(event);
    const held = waiting[kind];
    if (event.kind === 'network' && held.length >= WAITING_LIMITS[kind]) return;
    sequence += 1;
    held.push({ event: traceOnly && event.kind === 'log' ? { kind: 'log', entry: { ...event.entry, traceOnly: true } } : event, at: timestamp(), sequence });
    if (held.length > WAITING_LIMITS[kind]) held.shift();
  };
  return {
    push(entry) {
      pass({ kind: 'log', entry: cutEntry(entry) });
    },
    navigated(line) {
      if (typeof line === 'string' && line.trim() !== '') pass({ kind: 'navigation', line });
    },
    network(event) {
      if (typeof event.method === 'string' && event.method.trim() !== '' && typeof event.url === 'string' && event.url.trim() !== '') {
        pass({ kind: 'network', network: event });
      }
    },
    route(next, options) {
      sink = next;
      traceOnly = next === undefined && options?.traceOnly === true;
      if (sink === undefined) return;
      const held = Object.values(waiting).flatMap((each) => each.splice(0));
      for (const { event, at } of held.toSorted((a, b) => a.sequence - b.sequence)) sink(event, at);
    },
  };
}

function cutEntry(entry: AppLogEntry): AppLogEntry {
  const { location, error } = entry;
  return {
    ...entry,
    text: cutField(entry.text),
    ...(location === undefined ? {} : { location: { ...location, url: cutField(location.url) } }),
    ...(error === undefined ? {} : { error: { name: cutField(error.name), message: cutField(error.message), stack: cutField(error.stack) } }),
  };
}

export function cutField(text: string): string {
  if (text.length <= MAX_APP_LOG_FIELD_CHARS) {
    return text;
  }

  let end = MAX_APP_LOG_FIELD_CHARS - marker(text.length).length;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }

  const kept = Buffer.from(text.slice(0, end), 'utf16le').toString('utf16le');
  return `${kept}${marker(text.length - end)}`;
}

function marker(count: number): string {
  return `…[cut: ${count} more characters]`;
}

export function createDownloadRoute(onFailure: (cause: unknown) => void): DownloadRoute {
  type Download = Parameters<DownloadRoute['push']>[0];
  type Sink = Parameters<DownloadRoute['route']>[0] & {};
  let sink: Sink | undefined;
  const waiting: Download[] = [];
  let writes: Promise<void> = Promise.resolve();
  const hand = (to: Sink, download: Download): void => {
    let task: ReturnType<Sink>;
    try {
      task = to(download);
    } catch (cause) {
      writes = writes.then(() => {
        onFailure(cause);
      });
      return;
    }
    writes = writes.then(() => (typeof task === 'function' ? task() : task)).catch(onFailure);
  };
  return {
    push(download) {
      if (sink !== undefined) hand(sink, download);
      else if (waiting.length < MAX_WAITING_DOWNLOADS) waiting.push(download);
    },
    route(next) {
      sink = next;
      if (next !== undefined) for (const download of waiting.splice(0)) hand(next, download);
    },
    async settled() {
      for (let current = writes; ; current = writes) {
        await current;
        if (current === writes) return;
      }
    },
  };
}

function isPosition(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1);
}

function locationOf(value: unknown): LogLocation | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) return null;
  const { url, line, column } = value as Partial<Record<keyof LogLocation, unknown>>;
  if (typeof url !== 'string' || !isPosition(line) || !isPosition(column)) return null;
  return { url, ...(line === undefined ? {} : { line }), ...(column === undefined ? {} : { column }) };
}

function errorPartsOf(value: unknown): ErrorParts | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) return null;
  const { name, message, stack } = value as Partial<Record<keyof ErrorParts, unknown>>;
  if (typeof name !== 'string' || typeof message !== 'string' || typeof stack !== 'string') return null;
  return { name, message, stack };
}

function originOf(event: EngineLogOrigin): EngineLogOrigin | null {
  const screenId: unknown = event.screenId;
  const firstScreen: unknown = event.firstScreen;
  const traceOnly: unknown = event.traceOnly;
  if (screenId !== undefined && (typeof screenId !== 'string' || screenId === '' || screenId === FIRST_SCREEN)) return null;
  if (firstScreen !== undefined && typeof firstScreen !== 'boolean') return null;
  if (firstScreen === true && screenId === undefined) return null;
  if (traceOnly !== undefined && typeof traceOnly !== 'boolean') return null;
  return {
    ...(screenId === undefined ? {} : { screenId }),
    ...(firstScreen === true ? { firstScreen: true } : {}),
    ...(traceOnly === true ? { traceOnly: true } : {}),
  };
}

function isLine(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function errorLine({ name, message, stack }: ErrorParts): string {
  const head = [name, message].filter(Boolean).join(': ') || 'Uncaught error';
  const top = stack.split('\n').find((frame) => frame.trim().startsWith('at '))?.trim();
  return top === undefined ? head : `${head} ${top}`;
}

type ErrorParts = NonNullable<Extract<EngineEvent, { type: 'pageError' }>['error']>;

/**
 * A `console` or `pageError` event as the session takes it: the
 * contract's fields only, so nothing else an engine put on it travels
 * further, and a `pageError`'s text, when the engine gave none, its
 * error's `name: message` and the top frame of its stack.
 */
export type LogEvent =
  | Extract<EngineEvent, { readonly type: 'console' }>
  | (Extract<EngineEvent, { readonly type: 'pageError' }> & { readonly text: string });

export function acceptLogEvent(event: Extract<EngineEvent, { type: 'console' | 'pageError' }>): LogEvent | undefined {
  const origin = originOf(event);
  if (origin === null) return undefined;
  if (event.type === 'console') {
    const location = locationOf(event.location);
    if (!CONSOLE_LEVELS.has(event.level) || !isLine(event.text) || location === null) return undefined;
    return { type: 'console', level: event.level, text: event.text, ...(location === undefined ? {} : { location }), ...origin };
  }

  const error = errorPartsOf(event.error);
  if (error === null) return undefined;
  if (event.text !== undefined && !isLine(event.text)) return undefined;
  const text = event.text ?? (error === undefined ? undefined : errorLine(error));
  if (text === undefined) return undefined;
  return { type: 'pageError', text, ...(error === undefined ? {} : { error }), ...origin };
}

export function logEventEntry(event: LogEvent): AppLogEntry {
  const origin = {
    ...(event.screenId === undefined ? {} : { screenId: event.screenId }),
    ...(event.firstScreen === true ? { firstScreen: true } : {}),
    ...(event.traceOnly === true ? { traceOnly: true } : {}),
  };
  if (event.type === 'console') {
    return { source: 'console', level: event.level, text: event.text, ...(event.location === undefined ? {} : { location: event.location }), ...origin };
  }

  return { source: 'error', level: 'error', text: event.text, ...(event.error === undefined ? {} : { error: event.error }), ...origin };
}

function networkLevel(event: Extract<EngineEvent, { type: 'network' }>): AppLogEntry['level'] {
  const status = event.status ?? 0;
  if ((typeof event.error === 'string' && event.error !== '') || status >= 500) return 'error';
  return status >= 400 ? 'warning' : 'info';
}

export function appLogEntry(event: Extract<EngineEvent, { type: 'network' | 'system' }>): AppLogEntry | undefined {
  switch (event.type) {
    case 'system':
      if (!APP_LOG_LEVELS.has(event.level) || !isLine(event.text)) return undefined;
      return { source: 'system', level: event.level, text: event.text };
    case 'network': {
      if (typeof event.method !== 'string' || typeof event.url !== 'string') return undefined;
      const reason = typeof event.statusText === 'string' && event.statusText !== '' ? ` ${event.statusText}` : '';
      const statusPart = typeof event.status === 'number' ? `${event.status}${reason}` : undefined;
      const errorPart = typeof event.error === 'string' && event.error !== '' ? event.error : undefined;
      const outcome = [statusPart, errorPart].filter((part) => part !== undefined).join(' ');
      const url = networkUrlLabel(event.url);
      return { source: 'network', level: networkLevel(event), text: `${event.method} ${url}${outcome === '' ? '' : ` ${outcome}`}` };
    }
  }
}

const nonEmpty = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const nonNegInt = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined);
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function authorityStartOf(url: string, scheme: RegExpExecArray | null): number {
  if (scheme !== null) return scheme[0].length;
  return /^[/\\]{2}/.test(url) ? 2 : -1;
}

export function networkUrlLabel(url: unknown): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (trimmed === '') return '';
  const labeled = navigationLabel(trimmed);
  if (labeled !== '') return labeled;
  const withoutQuery = trimmed.replace(/[?#].*$/s, '');
  if (/^[/\\][^/?#\\]*:[^/?#\\]*@/.test(withoutQuery)) return '';
  const scheme = /^[a-zA-Z][a-zA-Z\d+.-]*:[/\\]{2}/.exec(withoutQuery);
  const authorityStart = authorityStartOf(withoutQuery, scheme);
  if (authorityStart !== -1) {
    const rest = withoutQuery.slice(authorityStart);
    const sepIndex = rest.search(/[/\\]/);
    const authorityEnd = sepIndex === -1 ? withoutQuery.length : authorityStart + sepIndex;
    const atIndex = withoutQuery.lastIndexOf('@', authorityEnd - 1);
    if (atIndex >= authorityStart) {
      return `${withoutQuery.slice(0, authorityStart)}${withoutQuery.slice(atIndex + 1)}`;
    }
  }
  return withoutQuery;
}

export function normalizeNetworkEvent(event: Extract<EngineEvent, { type: 'network' }>): AppNetworkEvent | undefined {
  const method = nonEmpty(event.method);
  const url = nonEmpty(networkUrlLabel(event.url));
  if (method === undefined || url === undefined) return undefined;
  const status = nonNegInt(event.status);
  const error = nonEmpty(event.error);
  const allowBody = status !== undefined && status >= 400;
  const durationMs = typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) && event.durationMs >= 0 ? Math.round(event.durationMs) : undefined;
  const parsedStartedAt = typeof event.startedAt === 'string' ? Date.parse(event.startedAt) : Number.NaN;
  const isoStartedAt = Number.isFinite(parsedStartedAt) ? new Date(parsedStartedAt).toISOString() : undefined;
  const startedAt = isoStartedAt !== undefined && ISO_TIMESTAMP_PATTERN.test(isoStartedAt) ? isoStartedAt : undefined;
  return obj({
    method,
    url,
    status,
    statusText: nonEmpty(event.statusText),
    error,
    resourceType: nonEmpty(event.resourceType),
    durationMs,
    startedAt,
    contentType: nonEmpty(event.contentType),
    responseBytes: nonNegInt(event.responseBytes),
    responseBody: allowBody && typeof event.responseBody === 'string' && event.responseBody !== '' ? event.responseBody : undefined,
  });
}

const MAX_ENVIRONMENT_FACTS = 8;
const MAX_ENVIRONMENT_KEY_CHARS = 40;
const MAX_ENVIRONMENT_VALUE_CHARS = 200;

export function createEnvironmentFacts(): EnvironmentFacts {
  const facts = new Map<string, string>();
  return {
    push(next) {
      if (typeof next !== 'object' || next === null) return;
      for (const [key, value] of Object.entries(next)) {
        if (typeof value !== 'string' || key.trim() === '' || value.trim() === '') continue;
        const name = key.trim();
        if (!facts.has(name) && facts.size >= MAX_ENVIRONMENT_FACTS) continue;
        facts.set(name, value.replace(/\s+/g, ' ').trim());
      }
    },
    read: (redact) =>
      facts.size === 0
        ? undefined
        : Object.fromEntries([...facts].map(([name, value]) => [bound(redact(name), MAX_ENVIRONMENT_KEY_CHARS), bound(redact(value), MAX_ENVIRONMENT_VALUE_CHARS)])),
  };
}

type HeardEvent = Extract<EngineEvent, { readonly type: 'notice' | 'network' | 'system' | 'navigation' | 'error' }> | LogEvent;

export function redactHeardEvent<T extends HeardEvent>(event: T, redact: (text: string) => string): T {
  const text = (value: unknown): unknown => (typeof value === 'string' ? redact(value) : value);
  switch (event.type) {
    case 'notice':
      return { ...event, message: redact(event.message) };
    case 'console':
      return { ...event, text: redact(event.text), ...(event.location === undefined ? {} : { location: { ...event.location, url: redact(event.location.url) } }) };
    case 'pageError':
      return { ...event, text: redact(event.text), ...(event.error === undefined ? {} : { error: redactErrorParts(event.error, redact) }) };
    case 'system':
      return { ...event, text: text(event.text) };
    case 'network':
      return {
        ...event,
        method: text(event.method),
        url: text(event.url),
        ...(event.statusText === undefined ? {} : { statusText: text(event.statusText) }),
        ...(event.error === undefined ? {} : { error: text(event.error) }),
        ...(event.startedAt === undefined ? {} : { startedAt: text(event.startedAt) }),
        ...(event.resourceType === undefined ? {} : { resourceType: text(event.resourceType) }),
        ...(event.contentType === undefined ? {} : { contentType: text(event.contentType) }),
        ...(event.responseBody === undefined ? {} : { responseBody: text(event.responseBody) }),
      };
    case 'navigation':
      return { ...event, line: text(event.line) };
    case 'error':
      return { ...event, error: redactedError(event.error, redact) };
  }
  return event;
}

export function redactErrorParts<T extends { readonly name: string; readonly message: string; readonly stack: string }>(error: T, redact: (text: string) => string): T {
  const name = redact(error.name);
  const message = redact(error.message);
  const stack = redact(error.stack);
  if (error.name === '' || error.message === '') return { ...error, name, message, stack };
  const header = redact(`${error.name}: ${error.message}`);
  if (header === `${name}: ${message}`) return { ...error, name, message, stack };
  if (header.startsWith(`${name}: `)) return { ...error, name, message: header.slice(name.length + 2), stack };
  return { ...error, name: '', message: header, stack };
}

function redactedError(error: unknown, redact: (text: string) => string, seen = new WeakSet<object>()): unknown {
  if (!(error instanceof Error)) return redact(typeof error === 'string' ? error : String(error));
  seen.add(error);
  const copy = Object.create(Object.getPrototypeOf(error) as object) as Error;
  for (const [key, value] of Object.entries(error)) {
    if (key === 'cause') continue;
    const field = redactedField(value, redact, seen);
    if (field !== undefined) Object.defineProperty(copy, key, { value: field, enumerable: true, writable: true, configurable: true });
  }
  Object.defineProperty(copy, 'message', { value: redact(error.message), writable: true, configurable: true });
  if (error.stack !== undefined) Object.defineProperty(copy, 'stack', { value: redact(error.stack), writable: true, configurable: true });
  return copy;
}

function redactedField(value: unknown, redact: (text: string) => string, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redact(value);
  if (typeof value !== 'object' || value === null) return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
  if (seen.has(value)) return undefined;
  if (value instanceof Error) return redactedError(value, redact, seen);
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactedField(item, redact, seen));
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const fields = Object.entries(value).flatMap(([key, item]) => {
    const field = redactedField(item, redact, seen);
    return field === undefined ? [] : [[key, field] as const];
  });
  return Object.fromEntries(fields);
}

export function tell<T>(listener: ((value: T) => unknown) | undefined, value: T): void {
  try {
    const result = listener?.(value);
    if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function') Promise.resolve(result).catch(() => undefined);
  } catch {
  }
}
