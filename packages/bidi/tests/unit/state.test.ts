import { describe, expect, it } from 'vitest';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { captureState, readState } from '../../src/state.ts';

/** A connection that answers `storage.getCookies` with no cookies and each tab's storage read with `reads[context]`, an error when that is a string. */
function browserWith(reads: Readonly<Record<string, unknown>>): BidiConnection {
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string } } };
      const read = reads[params.target?.context ?? ''];
      const reply = method === 'storage.getCookies' ? { type: 'success', id, result: { cookies: [], partitionKey: {} } } : typeof read === 'string' ? { type: 'error', id, error: read, message: '' } : { type: 'success', id, result: read };
      queueMicrotask(() => receive(JSON.stringify(reply)));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new BidiConnection(transport);
}

const storageRead = (origin: string, entries: readonly (readonly [string, string])[]) => ({
  type: 'success',
  realm: 'r',
  result: { type: 'array', value: [{ type: 'string', value: origin }, { type: 'array', value: entries.map(([key, value]) => ({ type: 'array', value: [{ type: 'string', value: key }, { type: 'string', value }] })) }] },
});

describe('captureState', () => {
  it('keeps the storage of each http(s) origin and skips an opaque one and a tab that closed', async () => {
    const connection = browserWith({ app: storageRead('http://localhost:3000', [['token', 'abc']]), blank: storageRead('null', []), gone: 'no such frame' });
    const state = await captureState(connection, 'user', ['app', 'blank', 'gone']);
    expect(state.data).toEqual({ cookies: [], origins: [{ origin: 'http://localhost:3000', localStorage: [['token', 'abc']] }] });
  });

  it("fails when a tab's storage cannot be read, rather than saving a session without it", async () => {
    const thrown = { type: 'exception', realm: 'r', exceptionDetails: { text: 'SecurityError', columnNumber: 0, lineNumber: 0, stackTrace: { callFrames: [] }, exception: { type: 'error' } } };
    await expect(captureState(browserWith({ app: thrown }), 'user', ['app'])).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(captureState(browserWith({ app: 'unknown error' }), 'user', ['app'])).rejects.toThrow(/unknown error/);
  });
});

const valid = {
  cookies: [{ name: 'sid', value: { type: 'string', value: 'secret-session' }, domain: 'localhost', path: '/', httpOnly: true, secure: false, sameSite: 'lax' }],
  origins: [{ origin: 'http://localhost:3000', localStorage: [['token', 'abc']] }],
};

describe('readState', () => {
  it('reads a snapshot this engine wrote', () => {
    expect(readState({ format: 'e2e-bidi-storage', version: 1, data: valid })).toEqual(valid);
  });

  it('refuses another format or version', () => {
    expect(() => readState({ format: 'e2e-web-storage', version: 1, data: valid })).toThrow(/unsupported state format e2e-web-storage@1/);
    expect(() => readState({ format: 'e2e-bidi-storage', version: 2, data: valid })).toThrow(/INVALID_STATE|unsupported/);
  });

  it.each([
    ['no cookies list', { origins: [] }],
    ['a cookie with no value', { cookies: [{ name: 'a', domain: 'x' }], origins: [] }],
    ['an opaque origin', { cookies: [], origins: [{ origin: 'file:///etc', localStorage: [] }] }],
    ['a storage entry that is not a pair of strings', { cookies: [], origins: [{ origin: 'http://a', localStorage: [['k', 1]] }] }],
  ])('refuses %s without echoing the snapshot', (_name, data) => {
    const error = (() => {
      try {
        readState({ format: 'e2e-bidi-storage', version: 1, data: { ...data, marker: 'secret-session' } as never });
      } catch (caught) {
        return caught as Error;
      }
      throw new Error('readState accepted it');
    })();
    expect(error.message).not.toContain('secret-session');
    expect(error).toMatchObject({ code: 'INVALID_STATE' });
  });
});
