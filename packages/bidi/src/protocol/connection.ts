/**
 * A thin WebDriver BiDi client: typed commands and events over one text
 * transport (a WebSocket to Firefox, the chromium-bidi mapper's stdio for
 * Chromium). Commands are matched to their responses by id; every pending
 * command is rejected once the transport closes.
 */

import type { Commands, Event as BidiEvent } from 'webdriver-bidi-protocol';

/** A text transport carrying BiDi messages. */
export interface BidiTransport {
  send(message: string): void;
  onMessage(handler: (message: string) => void): void;
  /** Runs `handler` once the transport is gone, with why when the transport knows. */
  onClose(handler: (reason?: string) => void): void;
  close(): void;
}

/** A BiDi command's method name, and its parameters and result. */
export type BidiMethod = keyof Commands;
export type BidiParams<M extends BidiMethod> = Commands[M]['params'];
export type BidiResult<M extends BidiMethod> = Commands[M]['returnType'];
/** A BiDi event's name, and its parameters. */
export type BidiEventName = BidiEvent['method'];
export type BidiEventParams<E extends BidiEventName> = Extract<BidiEvent, { method: E }>['params'];

/**
 * A BiDi error response: `error` is the protocol's error code (`no such
 * node`, `no such frame`, `invalid argument`), `message` the remote end's
 * own words.
 */
export class BidiError extends Error {
  readonly error: string;
  readonly method: string;

  constructor(method: string, error: string, message: string) {
    super(`${method}: ${error}${message === '' ? '' : `: ${message}`}`);
    this.name = 'BidiError';
    this.error = error;
    this.method = method;
  }
}

/** The connection closed with commands in flight, or before one was sent. */
export class BidiClosedError extends Error {
  constructor(reason: string | undefined) {
    super(`the browser connection closed${reason === undefined || reason === '' ? '' : `: ${reason}`}`);
    this.name = 'BidiClosedError';
  }
}

interface Pending {
  readonly method: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (cause: Error) => void;
}

type Listener = (params: never) => void;

/** One WebDriver BiDi session over a transport. */
export class BidiConnection {
  private nextId = 0;
  private closedReason: string | undefined;
  private isClosed = false;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly closeHandlers = new Set<(reason: string | undefined) => void>();

  constructor(private readonly transport: BidiTransport) {
    transport.onMessage((message) => this.receive(message));
    transport.onClose((reason) => this.shutDown(reason));
  }

  /** Whether the transport is gone. */
  get closed(): boolean {
    return this.isClosed;
  }

  /** Sends one command and resolves with its result, or rejects with a `BidiError` the remote end answered. */
  send<M extends BidiMethod>(method: M, params: BidiParams<M>): Promise<BidiResult<M>> {
    if (this.isClosed) return Promise.reject(new BidiClosedError(this.closedReason));
    this.nextId += 1;
    const id = this.nextId;
    return new Promise<BidiResult<M>>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (result: unknown) => void, reject });
      try {
        this.transport.send(JSON.stringify({ id, method, params }));
      } catch (cause) {
        this.pending.delete(id);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  /** Calls `handler` for each event named `event` until the returned function is called. */
  on<E extends BidiEventName>(event: E, handler: (params: BidiEventParams<E>) => void): () => void {
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const listener = handler as Listener;
    set.add(listener);
    return () => set.delete(listener);
  }

  /** Calls `handler` once, when the transport closes. */
  onClose(handler: (reason: string | undefined) => void): () => void {
    if (this.isClosed) {
      handler(this.closedReason);
      return () => undefined;
    }
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /** Closes the transport; pending commands reject. */
  close(): void {
    if (this.isClosed) return;
    try {
      this.transport.close();
    } finally {
      this.shutDown('closed by the engine');
    }
  }

  private receive(text: string): void {
    let parsed: unknown;
    try {
      // oxlint-disable-next-line e2e/no-unchecked-json -- a BiDi message; its shape is checked field by field below
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    // A line that is no message, such as `null` on the mapper's stdout, is dropped like one that is no JSON.
    if (typeof parsed !== 'object' || parsed === null) return;
    const message: { type?: unknown; id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown; message?: unknown } = parsed;
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      if (message.type === 'error') {
        pending.reject(new BidiError(pending.method, String(message.error ?? 'unknown error'), typeof message.message === 'string' ? message.message : ''));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (message.type === 'event' && typeof message.method === 'string') {
      const set = this.listeners.get(message.method);
      if (set === undefined) return;
      for (const listener of Array.from(set)) {
        try {
          listener(message.params as never);
        } catch {
          // A listener's fault is its own; the connection keeps serving the others.
        }
      }
    }
  }

  private shutDown(reason: string | undefined): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.closedReason = reason;
    const error = new BidiClosedError(reason);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const handler of Array.from(this.closeHandlers)) {
      try {
        handler(reason);
      } catch {
        // Nothing to report to.
      }
    }
    this.closeHandlers.clear();
  }
}
