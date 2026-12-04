import { describe, expect, it } from 'vitest';
import { BidiClosedError, BidiConnection, BidiError, type BidiTransport } from '../../src/protocol/connection.ts';

/** A transport the test answers by hand. */
function fakeTransport() {
  const sent: { id: number; method: string; params: unknown }[] = [];
  let receive: (message: string) => void = () => undefined;
  let closed: (reason?: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => sent.push(JSON.parse(message) as { id: number; method: string; params: unknown }),
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: (handler) => {
      closed = handler;
    },
    close: () => closed('closed by the client'),
  };
  return { transport, sent, receive: (message: unknown) => receive(JSON.stringify(message)), close: (reason?: string) => closed(reason) };
}

describe('BidiConnection', () => {
  it('matches responses to commands by id, in any order', async () => {
    const fake = fakeTransport();
    const connection = new BidiConnection(fake.transport);
    const first = connection.send('browsingContext.getTree', {});
    const second = connection.send('session.status', {});
    const [a, b] = fake.sent;
    fake.receive({ type: 'success', id: b!.id, result: { ready: true, message: '' } });
    fake.receive({ type: 'success', id: a!.id, result: { contexts: [] } });
    await expect(first).resolves.toEqual({ contexts: [] });
    await expect(second).resolves.toEqual({ ready: true, message: '' });
  });

  it('rejects a command the remote end refused with its error code', async () => {
    const fake = fakeTransport();
    const connection = new BidiConnection(fake.transport);
    const pending = connection.send('browsingContext.close', { context: 'gone' });
    fake.receive({ type: 'error', id: fake.sent[0]!.id, error: 'no such frame', message: 'Context gone not found' });
    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BidiError);
    expect(error).toMatchObject({ error: 'no such frame', method: 'browsingContext.close' });
  });

  it('drops a line that is JSON but no message, and keeps serving', async () => {
    const fake = fakeTransport();
    const connection = new BidiConnection(fake.transport);
    const pending = connection.send('session.status', {});
    for (const line of [null, 1, 'text', true]) expect(() => fake.receive(line)).not.toThrow();
    fake.receive({ type: 'success', id: fake.sent[0]!.id, result: { ready: true, message: '' } });
    await expect(pending).resolves.toEqual({ ready: true, message: '' });
  });

  it('delivers events to listeners until they unsubscribe', () => {
    const fake = fakeTransport();
    const connection = new BidiConnection(fake.transport);
    const seen: string[] = [];
    const stop = connection.on('browsingContext.load', (event) => seen.push(event.context));
    fake.receive({ type: 'event', method: 'browsingContext.load', params: { context: 'a', navigation: null, timestamp: 0, url: 'about:blank' } });
    stop();
    fake.receive({ type: 'event', method: 'browsingContext.load', params: { context: 'b', navigation: null, timestamp: 0, url: 'about:blank' } });
    expect(seen).toEqual(['a']);
  });

  it('rejects commands in flight and later ones once the transport closes, with the reason', async () => {
    const fake = fakeTransport();
    const connection = new BidiConnection(fake.transport);
    const reasons: (string | undefined)[] = [];
    connection.onClose((reason) => reasons.push(reason));
    const pending = connection.send('session.status', {});
    fake.close('the mapper exited');
    await expect(pending).rejects.toBeInstanceOf(BidiClosedError);
    await expect(connection.send('session.status', {})).rejects.toThrow(/the mapper exited/);
    expect(connection.closed).toBe(true);
    expect(reasons).toEqual(['the mapper exited']);
  });
});
