import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { readState, restoreState, type SeedTabs } from '../../src/state.ts';

/** A command the fake browser received. */
interface Sent {
  readonly id: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/**
 * A connection to a fake browser: `answer` returns a command's result, an
 * error string for an error reply, or undefined to leave it unanswered.
 * `emit` sends an event.
 */
function fakeBrowser(answer: (sent: Sent, emit: (method: string, params: unknown) => void, reply: (id: number, result: unknown) => void) => unknown): { connection: BidiConnection; sent: Sent[] } {
  let receive: (message: string) => void = () => undefined;
  const sent: Sent[] = [];
  const reply = (id: number, result: unknown): void => {
    const message = typeof result === 'string' ? { type: 'error', id, error: result, message: '' } : { type: 'success', id, result };
    queueMicrotask(() => receive(JSON.stringify(message)));
  };
  const emit = (method: string, params: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'event', method, params })));
  const transport: BidiTransport = {
    send: (message) => {
      const command = JSON.parse(message) as Sent;
      sent.push(command);
      const result = answer(command, emit, reply);
      if (result !== undefined) reply(command.id, result);
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return { connection: new BidiConnection(transport), sent };
}

/** Seed tabs that hand out `seed` and record which were closed. */
function seedTabs(): SeedTabs & { readonly closed: string[] } {
  const closed: string[] = [];
  return { closed, open: async () => 'seed', close: async (context) => void closed.push(context) };
}

/** Runs a `script.callFunction` declaration the way a page at `origin` would, against `storage`. */
function runInPage(sent: Sent, origin: string, storage: Map<string, string>): unknown {
  const { functionDeclaration, arguments: args } = sent.params as { functionDeclaration: string; arguments: unknown[] };
  const localStorage = { clear: () => storage.clear(), setItem: (key: string, value: string) => void storage.set(key, value) };
  const fn = runInNewContext(`(${functionDeclaration})`, { location: { origin }, localStorage }) as (...values: unknown[]) => unknown;
  const decode = (value: unknown): unknown => {
    const { type, value: inner } = value as { type: string; value: unknown };
    return type === 'array' ? (inner as unknown[]).map(decode) : inner;
  };
  const returned = fn(...args.map(decode));
  return { type: 'success', realm: 'r', result: typeof returned === 'boolean' ? { type: 'boolean', value: returned } : { type: 'undefined' } };
}

const data = { cookies: [], origins: [{ origin: 'http://localhost:3000', localStorage: [['token', 'secret-token'] as const] }] };

describe('restoreState', () => {
  it("writes the saved storage into the saved origin's page", async () => {
    const storage = new Map<string, string>();
    const { connection } = fakeBrowser((sent) => (sent.method === 'script.callFunction' ? runInPage(sent, 'http://localhost:3000', storage) : {}));
    const tabs = seedTabs();
    await restoreState(connection, 'user', data, tabs);
    expect([...storage]).toEqual([['token', 'secret-token']]);
    expect(tabs.closed).toEqual(['seed']);
  });

  it('writes nothing, and fails, when loading the origin ended on another one', async () => {
    const storage = new Map<string, string>();
    const { connection } = fakeBrowser((sent) => (sent.method === 'script.callFunction' ? runInPage(sent, 'https://elsewhere.example', storage) : {}));
    const tabs = seedTabs();
    await expect(restoreState(connection, 'user', data, tabs)).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('another origin') });
    expect(storage.size).toBe(0);
    expect(tabs.closed).toEqual(['seed']);
  });

  it('fails the seed request when the engine cannot answer it, so the navigation ends', async () => {
    let navigation: number | undefined;
    const { connection, sent } = fakeBrowser((command, emit, reply) => {
      if (command.method === 'session.subscribe') return { subscription: 's' };
      if (command.method === 'network.addIntercept') return { intercept: 'i' };
      if (command.method === 'browsingContext.navigate') {
        navigation = command.id;
        emit('network.beforeRequestSent', { context: 'seed', isBlocked: true, request: { request: 'r1' } });
        return undefined;
      }
      if (command.method === 'network.provideResponse') return 'unsupported operation';
      if (command.method === 'network.failRequest') {
        if (navigation !== undefined) reply(navigation, 'unknown error');
        return {};
      }
      return {};
    });
    const tabs = seedTabs();
    await expect(restoreState(connection, 'user', data, tabs)).rejects.toThrow(/unknown error/);
    expect(sent.find((command) => command.method === 'network.failRequest')?.params).toEqual({ request: 'r1' });
    expect(tabs.closed).toEqual(['seed']);
  });
});

describe('readState', () => {
  const cookie = { name: 'sid', value: { type: 'string', value: 'secret-session' }, domain: 'localhost' };

  it('reads a cookie whose optional fields are left out', () => {
    expect(readState({ format: 'e2e-bidi-storage', version: 1, data: { cookies: [cookie], origins: [] } }).cookies).toEqual([cookie]);
  });

  it.each([
    ['a cookie path that is not a string', { cookies: [{ ...cookie, path: 42 }], origins: [] }],
    ['a cookie sameSite the protocol does not name', { cookies: [{ ...cookie, sameSite: 'loose' }], origins: [] }],
    ['a cookie expiry that is not a whole number', { cookies: [{ ...cookie, expiry: -1 }], origins: [] }],
    ['an origin that is no URL', { cookies: [], origins: [{ origin: 'http://[', localStorage: [] }] }],
    ['an origin with a path', { cookies: [], origins: [{ origin: 'http://localhost:3000/app', localStorage: [] }] }],
  ])('refuses %s before any state changes, without echoing the snapshot', (_name, snapshot) => {
    let error: Error | undefined;
    try {
      readState({ format: 'e2e-bidi-storage', version: 1, data: snapshot as never });
    } catch (caught) {
      error = caught as Error;
    }
    expect(error).toMatchObject({ code: 'INVALID_STATE' });
    expect(error?.message).not.toContain('secret-session');
  });
});
