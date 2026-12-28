import type { Readable, Writable } from 'node:stream';
import { debuglog } from 'node:util';
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping.js';
import { cborEnvelopeSize, decodeCborMessage, encodeCborMessage, type CborMessage } from './cbor.ts';

const debugCdp = debuglog('e2e:cdp');

type Commands = ProtocolMapping.Commands;
type Events = ProtocolMapping.Events;

export class ProtocolError extends Error {
  readonly method: string;
  readonly code: number | undefined;

  constructor(method: string, message: string, code?: number) {
    super(`${method}: ${message}`);
    this.name = 'ProtocolError';
    this.method = method;
    this.code = code;
  }
}

export interface Transport {
  send(message: CborMessage): void;
  onMessage(handler: (message: unknown) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

type FrameDecoder = (chunk: Buffer) => Generator<unknown, void>;

function cborDecoder(): FrameDecoder {
  let chunks: Buffer[] = [];
  let total = 0;
  return function* (chunk) {
    chunks.push(chunk);
    total += chunk.length;
    while (total >= 7) {
      let head = chunks[0]!;
      if (head.length < 7) {
        head = Buffer.concat(chunks, total);
        chunks = [head];
      }
      const size = cborEnvelopeSize(head);
      if (size === undefined || total < size) return;
      const joined = chunks.length === 1 ? head : Buffer.concat(chunks, total);
      const rest = joined.subarray(size);
      chunks = rest.length > 0 ? [rest] : [];
      total = rest.length;
      yield decodeCborMessage(joined, 0, size);
    }
  };
}

function jsonDecoder(): FrameDecoder {
  let chunks: Buffer[] = [];
  return function* (chunk) {
    let start = 0;
    for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
      const message = Buffer.concat([...chunks, chunk.subarray(start, end)]).toString('utf8');
      chunks = [];
      start = end + 1;
      yield JSON.parse(message);
    }
    if (start < chunk.length) chunks.push(chunk.subarray(start));
  };
}

const PIPE_FORMATS = {
  cbor: { decoder: cborDecoder, encode: encodeCborMessage },
  json: { decoder: jsonDecoder, encode: (message: CborMessage) => `${JSON.stringify(message)}\0` },
} as const;

export function pipeTransport(input: Readable, output: Writable, format: keyof typeof PIPE_FORMATS): Transport {
  const messages: ((message: unknown) => void)[] = [];
  const closes: (() => void)[] = [];
  const { decoder, encode } = PIPE_FORMATS[format];
  const decode = decoder();
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    input.destroy();
    output.destroy();
    for (const handler of closes) handler();
  };
  input.on('data', (chunk: Buffer) => {
    const decoded = decode(chunk);
    for (;;) {
      if (closed) return;
      let next: IteratorResult<unknown, void>;
      try {
        next = decoded.next();
      } catch {
        close();
        return;
      }
      if (next.done === true) return;
      for (const handler of messages) handler(next.value);
    }
  });
  input.on('end', close);
  input.on('close', close);
  input.on('error', close);
  output.on('close', close);
  output.on('error', close);
  return {
    send(message) {
      if (closed) throw new Error('connection closed');
      output.write(encode(message));
    },
    onMessage: (handler) => void messages.push(handler),
    onClose: (handler) => void closes.push(handler),
    close,
  };
}

interface Message {
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message: string };
  readonly sessionId?: string;
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly method: string;
  readonly sessionId: string;
}

function readMessage(parsed: unknown): Message | undefined {
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { id, method, params, result, error, sessionId } = parsed as Record<string, unknown>;
  const failure = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined;
  return {
    ...(typeof id === 'number' ? { id } : {}),
    ...(typeof method === 'string' ? { method } : {}),
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
    params,
    result,
    ...(failure === undefined ? {} : { error: { message: String(failure['message']), ...(typeof failure['code'] === 'number' ? { code: failure['code'] } : {}) } }),
  };
}

export class Connection {
  readonly root: Session;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly sessions = new Map<string, Session>();
  private readonly parents = new Map<string, string>();
  private closed = false;
  private readonly closeListeners = new Set<() => void>();

  constructor(private readonly transport: Transport) {
    this.root = new Session(this, '');
    transport.onMessage((decoded) => {
      let message: Message | undefined;
      try {
        message = readMessage(decoded);
      } catch {
        this.close();
        return;
      }
      if (message !== undefined) this.dispatch(message);
    });
    transport.onClose(() => this.handleClose());
  }

  session(sessionId: string): Session {
    if (sessionId === '') return this.root;
    let session = this.sessions.get(sessionId);
    if (session === undefined) {
      session = new Session(this, sessionId);
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  isClosed(): boolean {
    return this.closed;
  }

  onClose(handler: () => void): () => void {
    if (this.closed) handler();
    else this.closeListeners.add(handler);
    return () => void this.closeListeners.delete(handler);
  }

  send(method: string, params: unknown, sessionId: string): Promise<unknown> {
    if (this.closed) return Promise.reject(new ProtocolError(method, 'connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method, sessionId });
      try {
        this.transport.send({ id, method, params: params ?? {}, ...(sessionId === '' ? {} : { sessionId }) });
      } catch (cause) {
        this.pending.delete(id);
        reject(cause);
      }
    });
  }

  close(): void {
    if (this.closed) return;
    try {
      this.transport.close();
    } finally {
      this.handleClose();
    }
  }

  private dispatch(message: Message): void {
    if (this.closed) return;
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) pending.reject(new ProtocolError(pending.method, message.error.message, message.error.code));
      else pending.resolve(message.result ?? {});
      return;
    }
    if (message.method === undefined) return;
    const session = message.sessionId === undefined ? this.root : this.sessions.get(message.sessionId);
    if (message.method === 'Target.attachedToTarget' && message.sessionId !== undefined) {
      const id = (message.params as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof id === 'string') this.parents.set(id, message.sessionId);
    }
    if (message.method === 'Target.detachedFromTarget') {
      const id = (message.params as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof id === 'string') this.detachSession(id);
    }
    session?.emit(message.method, message.params ?? {});
  }

  detachSession(sessionId: string): void {
    if (sessionId === '') return;
    this.parents.delete(sessionId);
    for (const [child, parent] of Array.from(this.parents)) if (parent === sessionId) this.detachSession(child);
    const session = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    this.failPending(sessionId, (method) => new ProtocolError(method, 'session detached'));
    session?.markDetached();
  }

  failPending(sessionId: string, reason: (method: string) => Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.sessionId !== sessionId) continue;
      this.pending.delete(id);
      pending.reject(reason(pending.method));
    }
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new ProtocolError(pending.method, 'connection closed'));
    this.pending.clear();
    for (const session of this.sessions.values()) session.markDetached();
    this.sessions.clear();
    this.parents.clear();
    this.root.markDetached();
    for (const handler of this.closeListeners) handler();
    this.closeListeners.clear();
  }
}

export class Session {
  private detached = false;
  private readonly waiters = new Set<(error: Error) => void>();
  private readonly detachHandlers = new Set<() => void>();
  private readonly listeners = new Map<string, Set<(params: never) => void>>();

  constructor(
    private readonly connection: Connection,
    readonly sessionId: string,
  ) {}

  send<M extends keyof Commands>(method: M, ...params: Commands[M]['paramsType']): Promise<Commands[M]['returnType']> {
    if (this.connection.isClosed()) return Promise.reject(new ProtocolError(method, 'connection closed'));
    if (this.detached) return Promise.reject(new ProtocolError(method, 'session detached'));
    return this.connection.send(method, params[0], this.sessionId) as Promise<Commands[M]['returnType']>;
  }

  failPending(reason: (method: string) => Error): void {
    this.connection.failPending(this.sessionId, reason);
  }

  on<E extends keyof Events>(event: E, handler: (params: Events[E][0]) => void): () => void {
    if (this.detached || this.connection.isClosed()) return () => undefined;
    let handlers = this.listeners.get(event);
    if (handlers === undefined) {
      handlers = new Set();
      this.listeners.set(event, handlers);
    }
    handlers.add(handler);
    return () => this.off(event, handler);
  }

  off<E extends keyof Events>(event: E, handler: (params: Events[E][0]) => void): void {
    this.listeners.get(event)?.delete(handler);
  }

  once<E extends keyof Events>(event: E, predicate?: (params: Events[E][0]) => boolean, signal?: AbortSignal): Promise<Events[E][0]> {
    return new Promise((resolve, reject) => {
      if (this.detached || this.connection.isClosed()) {
        reject(new ProtocolError(event, this.connection.isClosed() ? 'connection closed' : 'session detached'));
        return;
      }
      const settle = (): void => {
        off();
        this.waiters.delete(fail);
        signal?.removeEventListener('abort', cancel);
      };
      const fail = (cause: unknown): void => {
        settle();
        reject(cause);
      };
      const cancel = (): void => fail(signal?.reason);
      const off = this.on(event, (params) => {
        try {
          if (predicate !== undefined && !predicate(params)) return;
        } catch (cause) {
          fail(cause);
          return;
        }
        settle();
        resolve(params);
      });
      this.waiters.add(fail);
      if (signal?.aborted) cancel();
      else signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  isDetached(): boolean {
    return this.detached;
  }

  onConnectionClose(handler: () => void): () => void {
    return this.connection.onClose(handler);
  }

  onDetach(handler: () => void): () => void {
    if (this.detached || this.connection.isClosed()) {
      handler();
      return () => undefined;
    }
    this.detachHandlers.add(handler);
    return () => void this.detachHandlers.delete(handler);
  }

  emit(event: string, params: unknown): void {
    const listeners = [...(this.listeners.get(event) ?? [])];
    for (const handler of listeners) {
      try {
        (handler as (params: unknown) => void)(params);
      } catch (cause) {
        debugCdp('CDP event listener for %s threw: %O', event, cause);
      }
    }
  }

  markDetached(): void {
    for (const reject of this.waiters) reject(new ProtocolError('event', this.connection.isClosed() ? 'connection closed' : 'session detached'));
    this.waiters.clear();
    this.detached = true;
    this.listeners.clear();
    const handlers = [...this.detachHandlers];
    this.detachHandlers.clear();
    for (const handler of handlers) {
      try {
        handler();
      } catch {
      }
    }
  }
}
