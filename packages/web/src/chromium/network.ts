import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { mimeTypeForPath } from './mime.ts';
import {
  EngineError, isE2EError, raceAbort, rejectUnknownOptions, TestError, timeoutOption, waitDeadline, withTimeout,
  type EngineCall, type EngineStepFactory, type WebResponse,
} from '@e2e-dev/core/engine';
import { urlPattern } from '@e2e-dev/dom';
import type { Protocol } from 'devtools-protocol';
import { ProtocolError, type Session } from '@e2e-dev/dom/cdp';
import type { BrowserMembers, PageResponse, WebRequest, WebRoute } from '../browser.ts';
import { browserOwned, configuredHeadersFor, lowercaseNames } from '../protected-app.ts';
import { parseContinue, parseFulfill, requireNoArguments, type ContinueDecision, type FulfillDecision } from '../route-options.ts';
import { routeMethodMatches, routePatternsEqual, toRoutePattern, toWaitPattern, type NormalizedRoutePattern, type RouteLimit } from '../route-pattern.ts';
import { message, type BackgroundHandlers } from '../support.ts';
import { isDisconnectedError } from './errors.ts';
import { statusPhrase } from './status-phrase.ts';

interface Settings {
  readonly resolveUrl: (url: string) => string;
  readonly projectPath: (path: string) => string;
  readonly handlers: BackgroundHandlers;
  readonly credentialScope: ReadonlySet<string>;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly basicAuth?: { readonly username: string; readonly password: string } | undefined;
  readonly step: EngineStepFactory;
  readonly onDisconnect: (handler: () => void) => () => void;
  readonly waiters: NetworkWaiters;
}

type RouteArgs = Parameters<BrowserMembers['route']>;
type WaitOptions = { timeout?: number } | undefined;
type HeadersMap = Readonly<Record<string, string>>;
type AbortListener = (url: string, requestId: string, frameId: string, resourceType: Protocol.Network.ResourceType) => void;
type Body = () => Promise<Buffer>;
type ReadBody = (start: () => Promise<Body>) => Promise<Body>;

interface Route {
  readonly pattern: NormalizedRoutePattern;
  readonly matches: (url: string) => boolean;
  readonly handler: RouteArgs[1];
  readonly timeoutMs: number;
  readonly limit: RouteLimit | undefined;
}

interface Interception {
  readonly request: WebRequest;
  readonly authoritative?: boolean;
  announced?: WebRequest;
  continued?: ContinueDecision;
  fulfilled?: Buffer;
}

interface InFlight {
  readonly request: WebRequest;
  readonly redirected: boolean;
  readonly resourceType: Protocol.Network.ResourceType | undefined;
  readonly frameId: string | undefined;
  interception?: Interception;
  waiting?: Listener<WebRequest>[];
  finish?: (result: Session | string) => void;
}

interface RedirectHeaders {
  readonly dropOnGet: readonly string[];
  readonly headers: HeadersMap;
  readonly beneathConfigured: HeadersMap | undefined;
  readonly replace: boolean;
  readonly browserAuthorization?: boolean;
}

interface SessionState {
  readonly worker: boolean;
  readonly serviceWorker: boolean;
  readonly requests: Map<string, InFlight>;
  readonly paused: Map<string, Interception>;
  readonly redirects: Map<string, RedirectHeaders>;
  readonly authAttempts: Set<string>;
  readonly fetchIds: Map<string, string>;
  readonly off: (() => void)[];
  registrationBlock?: string;
  pageUserAgent?: string;
  activeRoutes: number;
  intercepting: boolean;
  bypassing: boolean;
  cacheDisabled: boolean;
  configuring?: Promise<void>;
}

interface Candidate<T> {
  readonly view: T;
  readonly settle?: () => void;
}

type Listener<T> = (request: WebRequest, make: (signal: AbortSignal) => Candidate<T>) => void;

export class NetworkWaiters {
  readonly requests = new Set<Listener<WebRequest>>();
  readonly responses = new Set<Listener<PageResponse>>();
}

function postDataOf(request: Protocol.Network.Request): string | undefined {
  const entries = request.postDataEntries;
  const text = entries !== undefined && entries.length > 0 && entries.every((entry) => entry.bytes !== undefined)
    ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.concat(entries.map((entry) => Buffer.from(entry.bytes!, 'base64'))))
    : request.postData;
  return text || undefined;
}

const requestViews = new WeakMap<Protocol.Network.Request, WebRequest>();

export function requestView(request: Protocol.Network.Request): WebRequest {
  const known = requestViews.get(request);
  if (known !== undefined) return known;
  const { url, method, headers } = request;
  const postData = postDataOf(request);
  const view = { url, method, headers: lowercaseNames(headers), ...(postData === undefined ? {} : { postData }) };
  requestViews.set(request, view);
  return view;
}

const NATIVE_FETCH = globalThis.fetch;

function decodeBody(raw: Buffer, encodings: readonly string[]): Buffer | undefined {
  let current = raw;
  for (const encoding of [...encodings].toReversed()) {
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      current = zlib.gunzipSync(current, { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH });
    } else if (encoding === 'deflate') {
      try {
        current = zlib.inflateSync(current);
      } catch {
        current = zlib.inflateRawSync(current);
      }
    } else if (encoding === 'br') {
      current = zlib.brotliDecompressSync(current, { flush: zlib.constants.BROTLI_OPERATION_FLUSH, finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
    } else if (encoding === 'zstd') {
      const zstdDecompress = (zlib as typeof zlib & { zstdDecompressSync?: (buf: Buffer) => Buffer }).zstdDecompressSync;
      if (typeof zstdDecompress !== 'function') return undefined;
      current = zstdDecompress(current);
    } else if (encoding !== '' && encoding !== 'identity') {
      return undefined;
    }
  }
  return current;
}

function rawHttpRequest(
  url: string,
  method: string,
  headers: HeadersMap,
  payload: string | Buffer<ArrayBuffer> | undefined,
  signal: AbortSignal,
): Promise<{ readonly url: string; readonly status: number; readonly statusText: string; readonly headers: HeadersMap; readonly setCookies: readonly string[]; readonly body: Buffer; readonly failure?: Error }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;
    const bodyBuf = typeof payload === 'string' ? Buffer.from(payload) : payload;
    const outHeaders: Record<string, string> = { ...headers };
    if (bodyBuf !== undefined && outHeaders['content-length'] === undefined && outHeaders['transfer-encoding'] === undefined) {
      outHeaders['content-length'] = String(bodyBuf.byteLength);
    }
    const req = transport.request(parsed, { method, headers: outHeaders, signal }, (res) => {
      const chunks: Buffer[] = [];
      let completed = false;
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', (err) => reject(err));
      res.on('aborted', () => reject(new Error('upstream response aborted')));
      res.on('end', () => {
        completed = true;
        const status = res.statusCode ?? 0;
        const rawBytes = Buffer.concat(chunks);
        const bodyless = method.toUpperCase() === 'HEAD' || status === 204 || status === 304 || (status >= 100 && status < 200);
        const declaredLength = res.headers['content-length'] === undefined ? undefined : Number(res.headers['content-length']);
        if (!bodyless && declaredLength !== undefined && Number.isFinite(declaredLength) && rawBytes.byteLength < declaredLength) {
          reject(new Error(`upstream response truncated: received ${rawBytes.byteLength} of ${declaredLength} bytes`));
          return;
        }
        const responseHeaders: Record<string, string> = {};
        const setCookies: string[] = [];
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          const lower = key.toLowerCase();
          if (lower === 'set-cookie') {
            for (const entry of Array.isArray(value) ? value : [value]) setCookies.push(entry);
            responseHeaders['set-cookie'] = setCookies.join('\n');
          } else {
            responseHeaders[lower] = Array.isArray(value) ? value.join(', ') : value;
          }
        }
        let body: Buffer = rawBytes;
        let failure: Error | undefined;
        const encodings = responseHeaders['content-encoding']?.toLowerCase().split(',').map((e) => e.trim()).filter(Boolean);
        if (!bodyless && encodings !== undefined && encodings.length > 0 && rawBytes.byteLength > 0) {
          try {
            body = decodeBody(rawBytes, encodings) ?? rawBytes;
          } catch (cause) {
            failure = new Error(`failed to decompress '${encodings.join(', ')}' encoding: ${String(cause)}`, { cause });
          }
        }
        resolve({ url, status, statusText: res.statusMessage ?? '', headers: responseHeaders, setCookies, body, ...(failure === undefined ? {} : { failure }) });
      });
      res.on('close', () => {
        if (!completed) reject(new Error('upstream connection closed prematurely'));
      });
    });
    req.on('error', (err) => reject(err));
    if (bodyBuf !== undefined) req.end(bodyBuf);
    else req.end();
  });
}

function translateUpstreamError(cause: unknown, signal: AbortSignal): never {
  if (isE2EError(cause)) throw cause;
  if (signal.aborted) {
    const reason: unknown = signal.reason;
    if (reason instanceof Error && reason.name === 'TimeoutError') {
      throw new EngineError('OPERATION_TIMEOUT', 'route.fetch timed out', { retryable: false, cause });
    }
    throw cause;
  }
  if (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError')) throw cause;
  throw new EngineError('ENGINE_FAILURE', `route.fetch failed: ${message(cause)}`, { retryable: false, cause });
}

async function readResponseBody(api: 'route.fetch' | 'waitForResponse', read: Body): Promise<Body> {
  try {
    const bytes = await read();
    return async () => Buffer.from(bytes);
  } catch (cause) {
    const error = new TestError('ACTION_FAILED', `${api}: response body could not be read: ${message(cause)}`);
    return () => Promise.reject(error);
  }
}

function webResponse(url: string, status: number, statusText: string, headers: HeadersMap, body: Body): WebResponse {
  const text = async () => new TextDecoder('utf-8', { ignoreBOM: true }).decode(await body());
  return {
    url, status, ok: status >= 200 && status <= 299, statusText, headers, body, text,
    // oxlint-disable-next-line e2e/no-unchecked-json -- the public caller names T, unknown by default
    json: async <T = unknown>() => JSON.parse(await text()) as T,
  };
}

const REFETCH_SAFE_TYPES: ReadonlySet<Protocol.Network.ResourceType> = new Set(['Font', 'Image', 'Manifest', 'Media', 'Script', 'Stylesheet', 'TextTrack']);

export function refetchable(request: WebRequest, resourceType: Protocol.Network.ResourceType | undefined, response: Protocol.Network.Response): boolean {
  if (request.method !== 'GET' || !Number(lowercaseNames(response.headers)['content-length'])) return false;
  if (resourceType !== undefined && REFETCH_SAFE_TYPES.has(resourceType)) return true;
  return request.headers['sec-purpose']?.startsWith('prefetch') === true;
}

export async function loadFromCache(session: Session, url: string, frameId: string | undefined): Promise<Buffer> {
  const { resource } = await session.send('Network.loadNetworkResource', {
    url, ...(frameId === undefined ? {} : { frameId }), options: { disableCache: false, includeCredentials: true },
  });
  const chunks: Buffer[] = [];
  const handle = resource.stream;
  if (handle === undefined) return Buffer.alloc(0);
  for (;;) {
    const chunk = await session.send('IO.read', { handle });
    chunks.push(Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8'));
    if (chunk.eof) break;
  }
  await session.send('IO.close', { handle });
  return Buffer.concat(chunks);
}

function readWithBudget(call: EngineCall, start: () => Promise<Body>): Promise<Body> {
  const ms = Math.round(waitDeadline(call.timeoutMs).remaining());
  return withTimeout(raceAbort(start, call.signal, 'waitForResponse body'), ms, () => new TestError('ACTION_FAILED',
    `waitForResponse: response body did not finish within ${ms}ms`));
}

function responseCandidate(
  request: WebRequest, response: Protocol.Network.Response, read: Body, signal: AbortSignal, readBody: ReadBody,
): Candidate<PageResponse> {
  let settled = false;
  let pending: Promise<Body> | undefined;
  const start = () => pending ??= readResponseBody('waitForResponse', read);
  const body = async (): Promise<Buffer> => {
    if (!settled && !signal.aborted) {
      const during = await raceAbort(start(), signal, 'waitForResponse body').catch((cause: unknown) => {
        if (!settled) throw cause;
        return undefined;
      });
      if (during) return during();
    }
    return (await readBody(start))();
  };
  const view = { ...webResponse(response.url, response.status, response.statusText, lowercaseNames(response.headers), body), request };
  return { view, settle: () => { settled = true; void start(); } };
}

async function waitFor<T>(
  api: 'waitForRequest' | 'waitForResponse',
  listeners: Set<Listener<T>>,
  pattern: RouteArgs[0] | ((value: T) => boolean | Promise<boolean>),
  options: WaitOptions,
  call: EngineCall,
  base: () => string,
  onDisconnect: Settings['onDisconnect'],
): Promise<T> {
  rejectUnknownOptions(`context.${api}`, options, ['timeout']);
  const timeout = timeoutOption(options);
  const wanted = toWaitPattern(`context.${api}`, pattern);
  const url = typeof wanted === 'function' ? undefined : urlPattern(wanted.url, base);
  const scope = new AbortController();
  const signal = AbortSignal.any([scope.signal, call.signal]);
  let listener!: Listener<T>;
  let offDisconnect: () => void = () => undefined;
  const match = new Promise<Candidate<T>>((resolve, reject) => {
    offDisconnect = onDisconnect(() => reject(new EngineError('ENGINE_FAILURE', `${api} failed: connection closed`, { retryable: false })));
    listener = (request, make) => {
      if (typeof wanted !== 'function' && (!url?.matches(request.url) || !routeMethodMatches(wanted, request.method))) return;
      const candidate = make(signal);
      if (typeof wanted !== 'function') return resolve(candidate);
      try {
        void Promise.resolve(wanted(candidate.view)).then((accept) => { if (accept) resolve(candidate); }, reject);
      } catch (cause) {
        reject(cause);
      }
    };
    listeners.add(listener);
  });
  try {
    const accepted = await withTimeout(raceAbort(match, signal, api), timeout ? Math.min(call.timeoutMs, timeout) : call.timeoutMs,
      () => new EngineError('OPERATION_TIMEOUT', `${api} timed out`, { retryable: false }));
    accepted.settle?.();
    return accepted.view;
  } finally {
    listeners.delete(listener);
    offDisconnect();
    scope.abort();
  }
}

function headerEntries(headers: HeadersMap): Protocol.Fetch.HeaderEntry[] {
  return Object.entries(headers).flatMap(([name, field]) =>
    (name === 'set-cookie' ? field.split('\n') : [field]).map((value) => ({ name, value })));
}

function requestEntries(headers: HeadersMap, paused: Protocol.Network.Headers): Protocol.Fetch.HeaderEntry[] {
  const names = new Map(Object.keys(paused).map((name) => [name.toLowerCase(), name]));
  return headerEntries(headers).map(({ name, value }) => ({ name: names.get(name) ?? name, value }));
}

function challengesBasic(header: string | null): boolean {
  const challenges = header?.replace(/"(?:[^"\\]|\\.)*"/g, '""') ?? '';
  return /(?:^|,)\s*basic(?:\s|,|$)/i.test(challenges);
}

function forgetRequest(state: SessionState, id: string): void {
  state.paused.delete(id);
  state.requests.delete(id);
  state.redirects.delete(id);
  const fetchId = state.fetchIds.get(id);
  if (fetchId !== undefined) state.authAttempts.delete(fetchId);
  state.fetchIds.delete(id);
}

const REQUEST_KEPT = new Set(['origin', 'referer', 'access-control-request-headers', 'access-control-request-method']);

const BODY_HEADERS = ['content-type', 'content-encoding', 'content-language', 'content-location'];

function withoutConfigured(carried: HeadersMap, configured: HeadersMap, beneath: HeadersMap): HeadersMap {
  const headers = { ...carried };
  for (const name of Object.keys(configured)) {
    const own = name === 'authorization' ? undefined : beneath[name];
    if (own === undefined) delete headers[name];
    else headers[name] = own;
  }
  return headers;
}

function redirectHeaders(request: WebRequest, carried: HeadersMap, replay: RedirectHeaders): HeadersMap {
  const kept = replay.browserAuthorization && carried['authorization'] !== undefined ? { authorization: carried['authorization'] } : {};
  const headers: Record<string, string> = { ...(replay.replace ? kept : carried), ...replay.headers };
  if (request.method === 'GET') {
    for (const name of replay.dropOnGet) delete headers[name];
  }
  return headers;
}

function continueHeaders(request: WebRequest, overrides: HeadersMap): HeadersMap {
  const headers = { ...overrides };
  for (const [name, value] of Object.entries(headers)) {
    if (browserOwned(name) ||
      (/^x-(?:http-method(?:-override)?|method-override)$/.test(name) && /^(?:connect|trace|track)$/i.test(value))) {
      delete headers[name];
    }
  }
  for (const [name, value] of Object.entries(request.headers)) {
    if (REQUEST_KEPT.has(name) || (name.startsWith('sec-') && browserOwned(name))) headers[name] = value;
  }
  return headers;
}

function responseContentType({ contentType, json, path }: FulfillDecision): string | undefined {
  if (contentType !== undefined) return contentType;
  if (json !== undefined) return 'application/json';
  if (path !== undefined) return mimeTypeForPath(path) ?? 'application/octet-stream';
  return undefined;
}

async function fulfill(session: Session, requestId: string, interception: Interception, decision: FulfillDecision): Promise<void> {
  const { status, path: file, json } = decision;
  const bytes = file !== undefined ? await readFile(file) : Buffer.from(json !== undefined ? JSON.stringify(json) : decision.body ?? '');
  const headers = { ...lowercaseNames(decision.headers) };
  const { request } = interception;
  const origin = request.headers['origin'];
  if (origin && origin !== URL.parse(request.url)?.origin && headers['access-control-allow-origin'] === undefined) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-credentials'] ??= 'true';
    headers['vary'] = headers['vary'] === undefined ? 'Origin' : `${headers['vary']}, Origin`;
  }
  const type = responseContentType(decision);
  if (type !== undefined) headers['content-type'] = type;
  if (bytes.length) headers['content-length'] ??= String(bytes.length);
  interception.fulfilled = bytes;
  await session.send('Fetch.fulfillRequest', {
    requestId, responseCode: status, responsePhrase: statusPhrase(status),
    responseHeaders: headerEntries(headers), body: bytes.toString('base64'),
  });
}

function cookieExpiry(maxAge: number | undefined, expires: number | undefined): number | undefined {
  if (maxAge !== undefined) return maxAge <= 0 ? 1 : Math.floor(Date.now() / 1000) + maxAge;
  return expires === undefined ? undefined : Math.max(1, expires);
}

function parseSetCookie(header: string, url: URL): Protocol.Network.CookieParam | undefined {
  const parts = header.split(';');
  const first = parts.shift() ?? '';
  const eq = first.indexOf('=');
  if (eq <= 0) return undefined;
  const name = first.slice(0, eq).trim();
  if (name === '') return undefined;
  const value = first.slice(eq + 1).trim();
  const isLocal = url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  const secureOrigin = url.protocol === 'https:' || isLocal;
  let domain: string | undefined;
  let cookiePath: string | undefined;
  let maxAge: number | undefined;
  let expires: number | undefined;
  let secure = false;
  let httpOnly = false;
  let sameSite: Protocol.Network.CookieSameSite | undefined;
  for (const raw of parts) {
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    const sep = trimmed.indexOf('=');
    const attr = (sep === -1 ? trimmed : trimmed.slice(0, sep)).trim().toLowerCase();
    const val = sep === -1 ? '' : trimmed.slice(sep + 1).trim();
    switch (attr) {
      case 'domain': {
        const cleaned = val.replace(/^\./, '').toLowerCase();
        if (cleaned !== '') domain = cleaned;
        break;
      }
      case 'path':
        if (val.startsWith('/')) cookiePath = val;
        break;
      case 'max-age':
        if (/^-?\d+$/.test(val)) maxAge = Number(val);
        break;
      case 'expires': {
        const parsed = Date.parse(val);
        if (Number.isFinite(parsed)) expires = Math.floor(parsed / 1000);
        break;
      }
      case 'secure':
        secure = true;
        break;
      case 'httponly':
        httpOnly = true;
        break;
      case 'samesite': {
        const mode = val.toLowerCase();
        if (mode === 'strict') sameSite = 'Strict';
        else if (mode === 'lax') sameSite = 'Lax';
        else if (mode === 'none') sameSite = 'None';
        break;
      }
    }
  }
  const host = url.hostname.toLowerCase();
  if (domain !== undefined && host !== domain && !host.endsWith(`.${domain}`)) return undefined;
  if (secure && !secureOrigin) return undefined;
  if (name.startsWith('__Secure-') && (!secure || !secureOrigin)) return undefined;
  const validHostCookie = secure && secureOrigin && domain === undefined && cookiePath === '/';
  if (name.startsWith('__Host-') && !validHostCookie) return undefined;
  const lastSlash = url.pathname.lastIndexOf('/');
  const defaultPath = url.pathname.startsWith('/') && lastSlash > 0 ? url.pathname.slice(0, lastSlash) : '/';
  const finalExpires = cookieExpiry(maxAge, expires);
  const pathValue = cookiePath ?? defaultPath;
  const cookieUrl = secure ? url.href : `http://${url.host}${url.pathname}`;
  return {
    name,
    value,
    url: cookieUrl,
    path: pathValue,
    ...(domain === undefined ? {} : { domain: `.${domain}` }),
    ...(finalExpires === undefined ? {} : { expires: finalExpires }),
    ...(secure ? { secure: true } : { secure: false }),
    ...(httpOnly ? { httpOnly: true } : {}),
    ...(sameSite === undefined ? {} : { sameSite }),
  };
}

export class CdpNetworkManager {
  private readonly sessions = new Map<Session, SessionState>();
  private readonly requests: Set<Listener<WebRequest>>;
  private readonly responses: Set<Listener<PageResponse>>;
  private readonly abortListeners = new Set<AbortListener>();
  private readonly heldDocuments = new Map<string, { readonly count: number; readonly url: string }>();
  private readonly readBody: ReadBody;
  private readonly headers: HeadersMap | undefined;
  private routes: Route[] = [];
  private offline = false;

  constructor(private readonly settings: Settings) {
    this.headers = settings.headers === undefined ? undefined : lowercaseNames(settings.headers);
    this.requests = settings.waiters.requests;
    this.responses = settings.waiters.responses;
    this.readBody = settings.step({ name: 'context.waitForResponse.body' }, readWithBudget);
  }

  onRouteAbort(listener: AbortListener): () => void {
    this.abortListeners.add(listener);
    return () => void this.abortListeners.delete(listener);
  }

  heldDocument(frameId: string): string | undefined {
    return this.heldDocuments.get(frameId)?.url;
  }

  fulfilledBody(requestId: string): Buffer | undefined {
    for (const state of this.sessions.values()) {
      const fulfilled = state.requests.get(requestId)?.interception?.fulfilled;
      if (fulfilled !== undefined) return fulfilled;
    }
    return undefined;
  }

  private holdDocument(frameId: string, url: string): () => void {
    this.heldDocuments.set(frameId, { count: (this.heldDocuments.get(frameId)?.count ?? 0) + 1, url });
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const current = this.heldDocuments.get(frameId);
      if (current !== undefined && current.count > 1) this.heldDocuments.set(frameId, { count: current.count - 1, url: current.url });
      else this.heldDocuments.delete(frameId);
    };
  }

  async attachSession(session: Session, type: 'page' | 'worker' | 'service_worker' = 'page'): Promise<void> {
    if (this.sessions.has(session)) return;
    const state: SessionState = {
      worker: type === 'worker', serviceWorker: type === 'service_worker', requests: new Map(), paused: new Map(), redirects: new Map(), fetchIds: new Map(), authAttempts: new Set(),
      off: [], activeRoutes: 0, intercepting: false, bypassing: false, cacheDisabled: false,
    };
    this.sessions.set(session, state);
    const announce = (sent: InFlight, paused?: Interception) => {
      if (paused) {
        sent.interception = paused;
        const postData = sent.redirected ? paused.request.postData ?? sent.request.postData : sent.request.postData ?? paused.request.postData;
        Object.assign(sent.request, {
          headers: paused.authoritative ? paused.request.headers : { ...sent.request.headers, ...paused.request.headers },
          ...(postData === undefined ? {} : { postData }),
        });
        paused.announced = sent.request;
      }
      const waiting = sent.waiting;
      delete sent.waiting;
      for (const listener of waiting ?? []) {
        if (this.requests.has(listener)) listener(sent.request, () => ({ view: sent.request }));
      }
      if (paused?.continued) Object.assign(sent.request, paused.continued);
    };
    const ownerOf = (id: string, field: 'requests' | 'fetchIds' | 'redirects' = 'requests') => {
      if (state[field].has(id)) return state;
      for (const candidate of this.sessions.values()) {
        if (candidate[field].has(id)) return candidate;
      }
      return state;
    };
    const finish = (id: string, failure?: string) => {
      const owner = ownerOf(id);
      const sent = owner.requests.get(id);
      if (sent) announce(sent);
      sent?.finish?.(failure ?? session);
      if (owner.worker) forgetRequest(ownerOf(id, 'fetchIds'), id);
      forgetRequest(owner, id);
      if (owner !== state) forgetRequest(state, id);
    };
    state.off.push(
      session.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse, initiator, type: resourceType, frameId }) => {
        if (initiator.type === 'preflight' || /^data:/i.test(request.url)) return;
        const previous = state.requests.get(requestId);
        if (previous && redirectResponse) {
          announce(previous);
          if (!state.serviceWorker) this.response(session, requestId, previous, redirectResponse);
          previous.finish?.('Response body is unavailable for redirect responses');
        }
        const view = requestView(request);
        const sent: InFlight = {
          request: view, redirected: redirectResponse !== undefined, resourceType, frameId: state.worker ? undefined : frameId,
          waiting: state.serviceWorker ? [] : [...this.requests],
        };
        state.requests.set(requestId, sent);
        const fetchState = state.worker && state.intercepting ? ownerOf(requestId, 'fetchIds') : state;
        const paused = fetchState.paused.get(requestId);
        fetchState.paused.delete(requestId);
        if (paused || !state.intercepting || !/^https?:/.test(view.url)) announce(sent, paused);
      }),
      session.on('Network.responseReceived', ({ requestId, response }) => {
        const sent = ownerOf(requestId).requests.get(requestId);
        if (sent) {
          announce(sent);
          if (!state.serviceWorker) this.response(session, requestId, sent, response);
        }
      }),
      session.on('Network.loadingFinished', ({ requestId }) => finish(requestId)),
      session.on('Network.loadingFailed', ({ requestId, errorText }) => finish(requestId, errorText)),
      session.on('Fetch.requestPaused', (event) => {
        const view = requestView(event.request);
        const preflightMethod = view.method === 'OPTIONS' ? view.headers['access-control-request-method'] : undefined;
        const isPreflight = preflightMethod !== undefined && preflightMethod !== '';
        const preflightMatched = isPreflight && this.routes.some((route) =>
          route.limit?.spent !== true && route.matches(view.url) && routeMethodMatches(route.pattern, preflightMethod));
        const sent = event.networkId && !preflightMatched ? ownerOf(event.networkId).requests.get(event.networkId) : undefined;
        const { redirects } = event.networkId ? ownerOf(event.networkId, 'redirects') : state;
        const replay = event.networkId && !isPreflight ? redirects.get(event.networkId) : undefined;
        const redirected = event.redirectedRequestId !== undefined || sent?.redirected === true || sent?.interception !== undefined || replay !== undefined;
        const replayed = redirected && !isPreflight ? this.replayed(state, redirects, event.networkId, view, replay) : undefined;
        if (!redirected && !isPreflight && view.headers['user-agent'] !== undefined) state.pageUserAgent = view.headers['user-agent'];
        const sentHeaders = replayed && { ...Object.fromEntries(Object.entries(view.headers).filter(([name]) => browserOwned(name))), ...replayed };
        const shown = sentHeaders === undefined ? view : { ...view, headers: sentHeaders };
        const paused: Interception = {
          request: redirected ? shown : this.withConfigured(shown),
          ...(sentHeaders === undefined ? {} : { authoritative: true }),
        };
        if (event.networkId && !preflightMatched) {
          if (sent?.waiting) announce(sent, paused);
          else state.paused.set(event.networkId, paused);
          const earlier = state.fetchIds.get(event.networkId);
          if (earlier !== undefined && earlier !== event.requestId) state.authAttempts.delete(earlier);
          state.fetchIds.set(event.networkId, event.requestId);
        }
        const dispatch = (): Promise<void> => {
          if (preflightMatched) return this.preflight(session, event.requestId, paused.request.headers);
          if (isPreflight) return this.continuePreflight(session, state, event.requestId, paused.request);
          if (!redirected) return this.route(session, state, event, paused);
          return session.send('Fetch.continueRequest', {
            requestId: event.requestId, ...(replayed === undefined ? {} : { headers: requestEntries(replayed, event.request.headers) }),
          });
        };
        const work = dispatch().catch(() => {
          return session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' }).catch(() => undefined);
        });
        this.settings.handlers.track('route', work);
      }),
      session.on('Fetch.authRequired', (event) => {
        void this.authenticate(session, state, event).catch(() =>
          session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' }).catch(() => undefined));
      }),
      session.on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId === undefined) void this.reapplyOffline();
      }),
    );
    try {
      const setup = [this.configure(session, state)];
      if (type !== 'worker') setup.push(this.emulate(session));
      else if (this.offline) setup.push(this.emulate(session).catch(() => undefined));
      if (type === 'page' && this.headers !== undefined) setup.push(this.blockRegistration(session, state));
      await Promise.all(setup);
      state.off.push(session.onDetach(() => void this.detachSession(session).catch(() => undefined)));
    } catch (cause) {
      await this.detachSession(session);
      throw cause;
    }
  }

  private async blockRegistration(session: Session, state: SessionState): Promise<void> {
    const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'if (globalThis.ServiceWorkerContainer) ServiceWorkerContainer.prototype.register = async () => undefined',
    });
    state.registrationBlock = identifier;
  }

  async attachServiceWorker(session: Session): Promise<void> {
    const enabled = Promise.all([session.send('Network.enable'), session.send('Runtime.enable')]);
    await Promise.all([enabled, this.attachSession(session, 'service_worker')]);
    session.on('Inspector.targetReloadedAfterCrash', () => void session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined));
    await session.send('Runtime.runIfWaitingForDebugger');
  }

  async detachSession(session: Session): Promise<void> {
    const state = this.sessions.get(session);
    if (!state) return;
    this.sessions.delete(session);
    for (const remove of state.off) remove();
    for (const request of state.requests.values()) request.finish?.('session detached');
    if (state.worker) {
      for (const id of state.requests.keys()) {
        for (const parent of this.sessions.values()) if (parent.fetchIds.has(id)) forgetRequest(parent, id);
      }
      return;
    }
    state.requests.clear();
    state.paused.clear();
    state.redirects.clear();
    state.authAttempts.clear();
    state.fetchIds.clear();
    const reset: Promise<void>[] = [];
    if (state.registrationBlock !== undefined) reset.push(session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: state.registrationBlock }));
    reset.push(this.configure(session, state, true));
    if (this.offline) reset.push(this.emulate(session, false));
    await Promise.allSettled(reset);
    await this.reapplyOffline();
  }

  waitForRequest(pattern: Parameters<BrowserMembers['waitForRequest']>[0], options: WaitOptions, call: EngineCall): Promise<WebRequest> {
    return waitFor('waitForRequest', this.requests, pattern, options, call, () => this.settings.resolveUrl(''), this.settings.onDisconnect);
  }

  waitForResponse(pattern: Parameters<BrowserMembers['waitForResponse']>[0], options: WaitOptions, call: EngineCall): Promise<PageResponse> {
    return waitFor('waitForResponse', this.responses, pattern, options, call, () => this.settings.resolveUrl(''), this.settings.onDisconnect);
  }

  private response(session: Session, requestId: string, sent: InFlight, response: Protocol.Network.Response): void {
    if (!this.responses.size) return;
    const { continued, fulfilled } = sent.interception ?? {};
    const request = continued ? { ...sent.request, ...continued } : sent.request;
    if (continued?.url) response = { ...response, url: continued.url };
    const done = new Promise<Session | string>((resolve) => { sent.finish = resolve; });
    const bytes = async () => {
      if (response.status === 204 || request.method === 'HEAD') return Buffer.alloc(0);
      if (fulfilled && (response.status < 300 || response.status >= 400)) return fulfilled;
      const finished = await done;
      if (typeof finished === 'string') throw new Error(finished);
      const result = await finished.send('Network.getResponseBody', { requestId }).catch((cause: unknown) => {
        if (finished === session) throw cause;
        return session.send('Network.getResponseBody', { requestId });
      });
      if (result.body || fulfilled || !refetchable(request, sent.resourceType, response)) return Buffer.from(result.body, result.base64Encoded ? 'base64' : 'utf8');
      return loadFromCache(session, request.url, sent.frameId);
    };
    let pending: Promise<Buffer> | undefined;
    const read = () => pending ??= bytes();
    for (const listener of this.responses) {
      listener(request, (signal) => responseCandidate(request, response, read, signal, this.readBody));
    }
  }

  async addRoute(pattern: RouteArgs[0], handler: RouteArgs[1], call: EngineCall, limit?: RouteLimit): Promise<void> {
    const normalized = toRoutePattern('context.route', pattern);
    const { matches } = urlPattern(normalized.url, () => this.settings.resolveUrl(''));
    const route: Route = { pattern: normalized, handler, matches, timeoutMs: call.timeoutMs, limit };
    this.routes.unshift(route);
    try {
      await this.refresh();
    } catch (cause) {
      this.routes = this.routes.filter((entry) => entry !== route);
      if (!this.routes.length) await this.refresh().catch(() => undefined);
      throw cause;
    }
  }

  async removeRoutes(pattern: RouteArgs[0]): Promise<void> {
    const normalized = toRoutePattern('context.unroute', pattern);
    this.routes = this.routes.filter((route) => !routePatternsEqual(route.pattern, normalized));
    await this.refresh();
  }

  async dropRoute(limit: RouteLimit): Promise<void> {
    this.routes = this.routes.filter((route) => route.limit !== limit);
    await this.refresh();
  }

  async clearRoutes(): Promise<void> {
    this.routes = [];
    await this.refresh();
  }

  private async refresh(): Promise<void> {
    await this.eachSession((session, state) => this.configure(session, state));
  }

  private async eachSession(apply: (session: Session, state: SessionState) => Promise<void>): Promise<void> {
    await Promise.all(Array.from(this.sessions, ([session, state]) => apply(session, state).catch((cause: unknown) => {
      if (cause instanceof ProtocolError && cause.message.endsWith('session detached')) return;
      throw cause;
    })));
  }

  private configure(session: Session, state: SessionState, detach = false): Promise<void> {
    if (!detach && state.activeRoutes > 0 && !this.routes.length) return Promise.resolve();
    const bypass = !detach && this.headers !== undefined && !state.serviceWorker;
    const handleAuthRequests = !detach && this.settings.basicAuth !== undefined;
    const intercept = bypass || handleAuthRequests || (!detach && this.routes.length > 0);
    if (state.worker) {
      state.intercepting = intercept;
      return Promise.resolve();
    }
    const apply = async () => {
      const changes: Promise<void>[] = [];
      if (state.cacheDisabled !== intercept) {
        changes.push(session.send('Network.setCacheDisabled', { cacheDisabled: intercept }).then(() => { state.cacheDisabled = intercept; }));
      }
      if (state.bypassing !== bypass) {
        changes.push(session.send('Network.setBypassServiceWorker', { bypass }).then(() => { state.bypassing = bypass; }));
      }
      if (state.intercepting !== intercept) {
        const command = intercept ? session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }], handleAuthRequests }) : session.send('Fetch.disable');
        changes.push(command.then(() => { state.intercepting = intercept; }));
      }
      const failure = (await Promise.allSettled(changes)).find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    };
    const pending = state.configuring ? state.configuring.then(apply, apply) : apply();
    state.configuring = pending;
    return pending;
  }

  async setOffline(offline: boolean): Promise<void> {
    this.offline = offline;
    await this.eachSession((session) => this.emulate(session));
  }

  private async reapplyOffline(): Promise<void> {
    if (this.offline) await this.eachSession((session) => this.emulate(session)).catch(() => undefined);
  }

  private emulate(session: Session, offline = this.offline): Promise<void> {
    const conditions = { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
    if (this.sessions.get(session)?.worker) {
      return session.send('Network.emulateNetworkConditionsByRule', { offline, matchedNetworkConditions: [{ urlPattern: '', ...conditions }] }).then(() => undefined, (cause: unknown) => {
        if (isDisconnectedError(cause) || (cause instanceof ProtocolError && cause.code === -32601)) return;
        throw cause;
      });
    }
    return session.send('Network.emulateNetworkConditions', conditions);
  }

  private async authenticate(session: Session, state: SessionState, event: Protocol.Fetch.AuthRequiredEvent): Promise<void> {
    const { authChallenge, requestId } = event;
    const { basicAuth, credentialScope } = this.settings;
    const origin = URL.parse(authChallenge.origin)?.origin;
    const provide = basicAuth !== undefined && authChallenge.source !== 'Proxy' && origin !== undefined &&
      credentialScope.has(origin) && !state.authAttempts.has(requestId);
    if (provide) state.authAttempts.add(requestId);
    await session.send('Fetch.continueWithAuth', {
      requestId, authChallengeResponse: provide ? { response: 'ProvideCredentials', ...basicAuth } : { response: 'CancelAuth' },
    });
  }

  private configured(url: string): HeadersMap | undefined {
    return configuredHeadersFor(url, this.settings.credentialScope, this.headers);
  }

  private replayed(
    state: SessionState, redirects: SessionState['redirects'], networkId: string | undefined, request: WebRequest, known: RedirectHeaders | undefined,
  ): HeadersMap | undefined {
    const configured = this.configured(request.url);
    if (known === undefined && configured === undefined) return undefined;
    const replay: RedirectHeaders = known ?? {
      dropOnGet: request.method === 'GET' ? [] : BODY_HEADERS, headers: {}, beneathConfigured: undefined, replace: false,
    };
    const carried = replay.beneathConfigured === undefined
      ? request.headers
      : withoutConfigured(request.headers, this.headers ?? {}, replay.beneathConfigured);
    const own = redirectHeaders(request, carried, replay);
    if (networkId) redirects.set(networkId, { ...replay, beneathConfigured: configured || replay.beneathConfigured ? own : undefined });
    return continueHeaders(request, this.withoutRefill(state, request.headers, { ...own, ...configured }, replay.beneathConfigured));
  }

  private withConfigured(request: WebRequest): WebRequest {
    const configured = this.configured(request.url);
    return configured === undefined ? request : { ...request, headers: { ...request.headers, ...continueHeaders(request, configured) } };
  }

  private async upstream(session: Session, request: WebRequest, original: Protocol.Network.Request, timeoutMs: number): Promise<WebResponse> {
    const signal = AbortSignal.timeout(timeoutMs);
    const { basicAuth, credentialScope } = this.settings;
    const headers: Record<string, string> = { 'accept-encoding': 'gzip,deflate,br', ...request.headers, ...this.configured(request.url) };
    const entries = original.postDataEntries;
    let payload: string | Buffer<ArrayBuffer> | undefined = request.postData;
    if (entries?.length) {
      payload = Buffer.concat(entries.map(({ bytes }) => {
        if (bytes === undefined) throw new TestError('ACTION_FAILED', 'route.fetch: request body bytes are unavailable');
        return Buffer.from(bytes, 'base64');
      }));
    }
    if (original.hasPostData && payload === undefined) throw new TestError('ACTION_FAILED', 'route.fetch: request body bytes are unavailable');
    if (payload !== undefined) headers['content-type'] ??= 'application/octet-stream';
    const acceptsCredentials = (status: number, challenge: string | null): boolean => {
      if (status !== 401 || headers['authorization'] !== undefined) return false;
      return credentialScope.has(new URL(request.url).origin) && challengesBasic(challenge);
    };
    const storeCookies = async (setCookies: readonly string[], url: string): Promise<void> => {
      if (!setCookies.length) return;
      const targetUrl = new URL(url);
      const cookies = setCookies.map((header) => parseSetCookie(header, targetUrl)).filter((cookie): cookie is Protocol.Network.CookieParam => cookie !== undefined);
      if (cookies.length > 0) await raceAbort(() => Promise.all(cookies.map((cookie) => session.send('Network.setCookie', cookie).catch(() => undefined))), signal, 'route.fetch');
    };
    const authorize = async (credential: NonNullable<typeof basicAuth>): Promise<void> => {
      headers['authorization'] = `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString('base64')}`;
      if (headers['cookie'] !== undefined) return;
      const { cookies } = await raceAbort(() => session.send('Network.getCookies', { urls: [request.url] }).catch(() => ({ cookies: [] })), signal, 'route.fetch');
      if (cookies.length > 0) headers['cookie'] = cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
    };
    if (globalThis.fetch === NATIVE_FETCH && /^https?:/i.test(request.url)) {
      const sendRaw = () => raceAbort(() => rawHttpRequest(request.url, request.method, headers, payload, signal), signal, 'route.fetch');
      try {
        let result = await sendRaw();
        if (basicAuth && acceptsCredentials(result.status, result.headers['www-authenticate'] ?? null)) {
          await storeCookies(result.setCookies, result.url || request.url);
          await authorize(basicAuth);
          result = await sendRaw();
        }
        await storeCookies(result.setCookies, result.url || request.url);
        if (result.failure) throw result.failure;
        const bytes = result.body;
        return webResponse(result.url, result.status, result.statusText, result.headers, async () => Buffer.from(bytes));
      } catch (cause) {
        translateUpstreamError(cause, signal);
      }
    }
    const send = () => raceAbort(() => fetch(request.url, {
      signal, method: request.method, headers, redirect: 'manual',
      ...(payload === undefined ? {} : { body: payload }),
    }), signal, 'route.fetch');
    try {
      let result = await send();
      if (basicAuth && acceptsCredentials(result.status, result.headers.get('www-authenticate'))) {
        await result.body?.cancel();
        await storeCookies(result.headers.getSetCookie(), result.url || request.url);
        await authorize(basicAuth);
        result = await send();
      }
      const responseHeaders = Object.fromEntries(result.headers);
      const setCookies = result.headers.getSetCookie();
      if (setCookies.length) responseHeaders['set-cookie'] = setCookies.join('\n');
      await storeCookies(setCookies, result.url || request.url);
      if (result.bodyUsed) {
        const body = await readResponseBody('route.fetch', async () => Buffer.from(await result.arrayBuffer()));
        return webResponse(result.url, result.status, result.statusText, responseHeaders, body);
      }
      const bytes = Buffer.from(await raceAbort(() => result.arrayBuffer(), signal, 'route.fetch'));
      const body = async (): Promise<Buffer> => Buffer.from(bytes);
      return webResponse(result.url, result.status, result.statusText, responseHeaders, body);
    } catch (cause) {
      translateUpstreamError(cause, signal);
    }
  }

  private preflight(session: Session, requestId: string, headers: HeadersMap): Promise<void> {
    return session.send('Fetch.fulfillRequest', {
      requestId, responseCode: 204, responseHeaders: headerEntries({
        'access-control-allow-origin': headers['origin'] ?? '*',
        'access-control-allow-methods': headers['access-control-request-method']!,
        'access-control-allow-credentials': 'true',
        'access-control-allow-headers': headers['access-control-request-headers'] ?? '',
      }),
    });
  }

  private inherits(carried: HeadersMap, name: string): boolean {
    return carried[name] !== undefined && carried[name] === this.headers?.[name]?.trim();
  }

  private withoutRefill(state: SessionState, carried: HeadersMap, sent: HeadersMap, beneath?: HeadersMap): HeadersMap {
    const out = { ...sent };
    if (out['user-agent'] === undefined && (this.headers?.['user-agent'] !== undefined || this.inherits(carried, 'user-agent'))) {
      out['user-agent'] = beneath?.['user-agent'] ?? state.pageUserAgent ?? 'Mozilla/5.0';
    }
    if (out['accept-language'] === undefined && this.inherits(carried, 'accept-language')) {
      out['accept-language'] = '*';
    }
    return out;
  }

  private continuePreflight(session: Session, state: SessionState, requestId: string, request: WebRequest): Promise<void> {
    const configured = this.configured(request.url);
    const own = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !this.inherits(request.headers, name)));
    const changed = configured !== undefined || Object.keys(own).length < Object.keys(request.headers).length;
    return session.send('Fetch.continueRequest', {
      requestId,
      ...(changed ? { headers: headerEntries(continueHeaders(request, this.withoutRefill(state, request.headers, { ...own, ...configured }))) } : {}),
    });
  }

  private async route(session: Session, state: SessionState, event: Protocol.Fetch.RequestPausedEvent, interception: Interception): Promise<void> {
    const { requestId, networkId, frameId } = event;
    const { request } = interception;
    const resume = async ({ headers, postData, ...changes }: ContinueDecision = {}, recordContinued = false): Promise<void> => {
      const configured = this.configured(changes.url ?? request.url);
      const shown = this.configured(request.url);
      const given = headers === undefined
        ? undefined
        : Object.fromEntries(Object.entries(lowercaseNames(headers)).filter(([name, value]) => shown?.[name] !== value));
      const merged = given === undefined && configured === undefined ? undefined : { ...(given ?? request.headers), ...configured };
      if (merged && changes.url && new URL(changes.url).origin !== new URL(request.url).origin) {
        for (const name of ['cookie', 'authorization', 'proxy-authorization']) {
          if (configured?.[name] === undefined && merged[name] === request.headers[name]) delete merged[name];
        }
      }
      if (recordContinued) {
        const sentHeaders = merged ?? (shown === undefined ? undefined : lowercaseNames(event.request.headers));
        interception.continued = {
          ...changes,
          ...(sentHeaders === undefined ? {} : { headers: sentHeaders }),
          ...(postData === undefined ? {} : { postData }),
        };
        if (interception.announced) Object.assign(interception.announced, interception.continued);
      }
      if (networkId && merged) {
        const overrides = Object.fromEntries(Object.entries(given ?? {}).filter(([name, value]) => configured?.[name] !== value));
        const passedThrough = overrides['authorization'] !== undefined && overrides['authorization'] === request.headers['authorization'];
        if (passedThrough) delete overrides['authorization'];
        const dropOnGet = (changes.method ?? request.method) === 'GET' ? [] : BODY_HEADERS.filter((name) =>
          overrides[name] === undefined || overrides[name] === request.headers[name]);
        state.redirects.set(networkId, {
          dropOnGet, headers: overrides,
          beneathConfigured: configured && lowercaseNames(event.request.headers),
          replace: given !== undefined, browserAuthorization: passedThrough,
        });
      }
      await session.send('Fetch.continueRequest', {
        requestId, ...changes,
        ...(merged === undefined ? {} : { headers: requestEntries(continueHeaders(request, merged), event.request.headers) }),
        ...(postData === undefined ? {} : { postData: Buffer.from(postData).toString('base64') }),
      });
    };
    const abort = async (): Promise<void> => {
      const id = networkId ?? requestId;
      for (const listener of this.abortListeners) {
        try {
          listener(request.url, id, frameId, event.resourceType);
        } catch {
        }
      }
      await session.send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
    };
    const abortOnFailure = async (cause: unknown): Promise<void> => {
      if (cause instanceof ProtocolError && (cause.message.endsWith('Invalid InterceptionId.') || isDisconnectedError(cause) || this.sessions.get(session) !== state)) return;
      await abort().catch(() => undefined);
      throw cause;
    };
    const routes = this.routes.filter((route) =>
      route.limit?.spent !== true && route.matches(request.url) && routeMethodMatches(route.pattern, request.method));
    const release = routes.length > 0 && event.resourceType === 'Document' ? this.holdDocument(frameId, request.url) : () => undefined;
    const next = async (): Promise<void> => {
      const route = routes.shift();
      if (!route) return resume();
      if (!this.routes.includes(route) || route.limit?.admit() === false) return next();
      let decision: Promise<void> | undefined;
      let fellBack = false;
      const decide = (name: string, act: () => Promise<void>): Promise<void> => {
        if (decision) return Promise.reject(new TestError('ACTION_FAILED', `route handler already decided; ${name} called twice`));
        try {
          decision = act();
        } catch (cause) {
          return Promise.reject(cause);
        }
        if (name !== 'fallback') release();
        decision = decision.catch(abortOnFailure);
        void decision.catch(() => undefined);
        return decision;
      };
      const publicRoute: WebRoute = {
        request,
        fetch: async (...args: unknown[]) => {
          requireNoArguments('route.fetch', args);
          return this.upstream(session, request, event.request, route.timeoutMs);
        },
        fulfill: (response) => decide('fulfill', () => {
          const parsed = parseFulfill(response, this.settings.projectPath);
          return fulfill(session, requestId, interception, parsed);
        }),
        continue: (overrides) => decide('continue', () => {
          const result = parseContinue(overrides, request.url, this.settings.resolveUrl);
          return resume(result, true);
        }),
        fallback: (...args: unknown[]) => decide('fallback', () => {
          requireNoArguments('route.fallback', args);
          fellBack = true;
          return Promise.resolve();
        }),
        abort: (...args: unknown[]) => decide('abort', () => {
          requireNoArguments('route.abort', args);
          return abort();
        }),
      };
      try {
        await route.handler(publicRoute);
        if (!decision) throw new TestError('ACTION_FAILED', 'route handler returned without calling fulfill, continue, fallback, or abort');
        await decision;
      } catch (cause) {
        this.settings.handlers.fail(cause instanceof Error ? cause : new TestError('ACTION_FAILED', `route handler failed: ${message(cause)}`));
        if (!decision) await abort().catch(() => undefined);
        else await decision.catch(() => undefined);
      } finally {
        route.limit?.settle();
      }
      if (!fellBack) return;
      try {
        await next().catch(abortOnFailure);
      } catch (cause) {
        this.settings.handlers.fail(cause instanceof Error ? cause : new TestError('ACTION_FAILED', `route fallback failed: ${message(cause)}`));
      }
    };
    if (!routes.length) return resume();
    state.activeRoutes += 1;
    try {
      await next();
    } finally {
      release();
      state.activeRoutes -= 1;
      if (state.activeRoutes === 0 && !this.routes.length && this.sessions.get(session) === state) await this.configure(session, state);
    }
  }
}
