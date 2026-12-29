import { unescape } from 'node:querystring';
import { WebSocket } from 'ws';
import { Connection, type Transport } from '@e2e-dev/dom/cdp';
import type { CdpTarget } from '../../browser-connection.ts';

export interface ConnectOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

function endpointCredentials(endpoint: string): URL | undefined {
  const url = URL.parse(endpoint);
  return url !== null && (url.username !== '' || url.password !== '') ? url : undefined;
}

function credentialsAsHeader(target: CdpTarget): CdpTarget {
  const url = endpointCredentials(target.endpoint);
  if (url === undefined) return target;
  const credentials = `${unescape(url.username)}:${unescape(url.password)}`;
  url.username = '';
  url.password = '';
  const headers = target.headers ?? {};
  if (Object.keys(headers).some((name) => name.toLowerCase() === 'authorization')) return { endpoint: url.href, headers };
  return { endpoint: url.href, headers: { authorization: `Basic ${Buffer.from(credentials).toString('base64')}`, ...headers } };
}

export function connectionFailure(target: CdpTarget, cause: unknown): unknown {
  if (target.headers === undefined && endpointCredentials(target.endpoint) === undefined) return cause;
  const error = new Error('CDP connection failed; check the endpoint, handshake headers, and connection timeout');
  if (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) error.name = cause.name;
  return error;
}

async function fetchDiscovery(target: URL, headers: CdpTarget['headers'], signal: AbortSignal): Promise<Response> {
  if (headers !== undefined) return fetch(target, { signal, headers: { ...headers }, redirect: 'error' });
  let current = target;
  for (let hop = 0; hop < 5; hop += 1) {
    const response = await fetch(current, { signal, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (location === null) throw new Error(`CDP discovery redirect missing location (HTTP ${response.status})`);
      const next = new URL(location, current);
      if (next.origin !== target.origin) throw new Error('CDP discovery redirected across origins');
      current = next;
      continue;
    }
    return response;
  }
  throw new Error('CDP discovery exceeded maximum redirects');
}

async function debuggerUrl({ endpoint, headers }: CdpTarget, signal: AbortSignal): Promise<URL> {
  const url = new URL(endpoint);
  if (url.protocol === 'ws:' || url.protocol === 'wss:') return url;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Expected an HTTP(S) or WebSocket CDP endpoint');
  const trimmedPath = url.pathname.replace(/\/+$/, '');
  const hasVersion = trimmedPath.endsWith('/json/version');
  if (!hasVersion) url.pathname = `${trimmedPath}/json/version`;
  let response = await fetchDiscovery(url, headers, signal);
  if (response.status === 404 && !hasVersion) {
    await response.body?.cancel();
    const withSlash = new URL(url.href);
    withSlash.pathname = `${url.pathname}/`;
    response = await fetchDiscovery(withSlash, headers, signal);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`CDP discovery failed with HTTP ${response.status}`);
  }
  const body: unknown = await response.json();
  const address: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'webSocketDebuggerUrl') : undefined;
  if (typeof address !== 'string' || !/^wss?:\/\//i.test(address)) throw new Error('CDP discovery returned no webSocketDebuggerUrl');
  const socket = new URL(address);
  if (headers !== undefined && (socket.host !== url.host || (url.protocol === 'https:' && socket.protocol !== 'wss:'))) {
    throw new Error('CDP discovery returned an untrusted WebSocket endpoint');
  }
  return socket;
}

function handshake(url: URL, headers: CdpTarget['headers'], signal: AbortSignal): Promise<Connection> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = new WebSocket(url, { headers: { ...headers }, perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    const abort = (): void => {
      reject(signal.reason);
      socket.terminate();
    };
    signal.addEventListener('abort', abort, { once: true });
    socket.on('error', (error) => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
    socket.once('open', () => {
      signal.removeEventListener('abort', abort);
      const transport: Transport = {
        send: (message) => socket.send(JSON.stringify(message)),
        onMessage: (handler) => socket.on('message', (data) => {
          const message = Array.isArray(data) ? Buffer.concat(data) : data;
          const bytes = Buffer.isBuffer(message) ? message : Buffer.from(message);
          let parsed: unknown;
          try {
            parsed = JSON.parse(bytes.toString('utf8'));
          } catch {
            socket.terminate();
            return;
          }
          handler(parsed);
        }),
        onClose: (handler) => socket.once('close', handler),
        close: () => socket.terminate(),
      };
      resolve(new Connection(transport));
    });
  });
}

function unwrapFetchFailure(cause: unknown): unknown {
  if (!(cause instanceof TypeError) || cause.message !== 'fetch failed' || !(cause.cause instanceof Error)) return cause;
  const inner = cause.cause;
  if (inner.message !== '') return inner;
  if (inner instanceof AggregateError) {
    const nested = inner.errors.filter((entry): entry is Error => entry instanceof Error && entry.message !== '');
    const messages = [...new Set(nested.map((entry) => entry.message))];
    if (messages.length === 1) return nested[0];
    if (messages.length > 1) return new Error(messages.join('; '));
  }
  return cause;
}

export async function openCdpSocket(target: CdpTarget, options: ConnectOptions): Promise<{ connection: Connection; close(): void }> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  try {
    signal.throwIfAborted();
    const resolved = credentialsAsHeader(target);
    const url = await debuggerUrl(resolved, signal);
    const connection = await handshake(url, resolved.headers, signal);
    return { connection, close: () => connection.close() };
  } catch (cause) {
    throw connectionFailure(target, unwrapFetchFailure(cause));
  }
}
