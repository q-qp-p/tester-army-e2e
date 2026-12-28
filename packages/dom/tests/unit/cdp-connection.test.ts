import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { decodeCborMessage, encodeCborMessage } from '../../src/cdp/cbor.ts';
import { Connection, pipeTransport, ProtocolError, type Transport } from '../../src/cdp/connection.ts';

interface Command {
  id: number;
  sessionId?: string;
  method: string;
  params: Record<string, unknown>;
}

function wire(reply?: (command: Command) => object) {
  const commands: Command[] = [];
  let receive: (message: unknown) => void;
  let closed: () => void;
  const emit = (message: object) => receive(message);
  const transport: Transport = {
    send(message) {
      const command: Command = { id: message.id, method: message.method, ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }), params: (message.params ?? {}) as Record<string, unknown> };
      commands.push(command);
      if (reply !== undefined) emit({ id: command.id, ...reply(command) });
    },
    onMessage(handler) { receive = handler; },
    onClose(handler) { closed = handler; },
    close() { closed(); },
  };
  return { commands, emit, connection: new Connection(transport) };
}

describe('flat CDP sessions', () => {
  it('matches each answer to its command, and sends a session\'s commands with its id', async () => {
    const { connection, emit, commands } = wire();
    const version = connection.root.send('Browser.getVersion');
    const title = connection.session('S1').send('Runtime.evaluate', { expression: 'document.title' });
    expect(commands).toEqual([
      { id: 1, method: 'Browser.getVersion', params: {} },
      { id: 2, method: 'Runtime.evaluate', params: { expression: 'document.title' }, sessionId: 'S1' },
    ]);
    emit({ id: 2, result: { result: { type: 'string', value: 'Hi' } } });
    emit({ id: 1, result: { product: 'Chrome/1' } });
    expect((await title).result.value).toBe('Hi');
    expect((await version).product).toBe('Chrome/1');
  });

  it('routes events by session, unsubscribes listeners and rejects pending work on detach', async () => {
    const { connection, emit, commands } = wire();
    const a = connection.session('a');
    const b = connection.session('b');
    const first = a.send('Page.enable');
    const second = b.send('Page.enable');
    const event = a.once('Runtime.consoleAPICalled', ({ type }) => type === 'debug');
    const listener = vi.fn();
    const off = a.on('Runtime.consoleAPICalled', listener);
    const method = 'Runtime.consoleAPICalled';
    emit({ sessionId: 'b', method, params: { type: 'debug' } });
    emit({ sessionId: 'a', method, params: { type: 'log' } });
    off();
    emit({ sessionId: 'a', method, params: { type: 'debug', timestamp: 42 } });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(await event).toMatchObject({ timestamp: 42 });
    const pending = a.once('Page.loadEventFired');
    emit({ method: 'Target.detachedFromTarget', params: { sessionId: 'a' } });
    await expect(first).rejects.toThrow('session detached');
    await expect(pending).rejects.toThrow('session detached');
    await expect(a.send('Page.enable')).rejects.toBeInstanceOf(ProtocolError);
    emit({ id: commands[1]!.id, result: {} });
    await second;
    const close = vi.fn();
    connection.onClose(close);
    const root = connection.root.send('Browser.getVersion');
    connection.close();
    connection.close();
    await expect(root).rejects.toThrow('connection closed');
    expect(close).toHaveBeenCalledTimes(1);
    expect(connection.isClosed()).toBe(true);
  });

  it('keeps delivering events and replies after a listener throws', async () => {
    const { connection, emit, commands } = wire();
    const tab = connection.session('a');
    tab.on('Page.loadEventFired', () => { throw new Error('listener failed'); });
    const loaded = tab.once('Page.loadEventFired');
    const enabled = tab.send('Page.enable');
    emit({ sessionId: 'a', method: 'Page.loadEventFired', params: { timestamp: 42 } });
    emit({ id: commands[0]!.id, result: {} });
    expect(await loaded).toEqual({ timestamp: 42 });
    await enabled;
    connection.close();
  });

  it('preserves protocol error codes', async () => {
    const { connection } = wire(() => ({ error: { code: -32000, message: 'target gone' } }));
    await expect(connection.root.send('Browser.getVersion')).rejects.toMatchObject({ method: 'Browser.getVersion', code: -32000 });
    connection.close();
  });
});

describe('debugging pipe', () => {
  it('reads split CBOR envelopes, non-ASCII strings, and multiple frames in one chunk', () => {
    const input = new PassThrough();
    const transport = pipeTransport(input, new PassThrough(), 'cbor');
    const messages: unknown[] = [];
    transport.onMessage((message) => messages.push(message));
    const first = encodeCborMessage({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression: '💡\uD800', count: -0, bad: Number.NaN, nested: [{ ['__proto__']: 'own' }] },
    });
    const second = encodeCborMessage({ id: 2, method: 'Browser.getVersion', params: {} });
    const combined = Buffer.concat([first, second]);
    input.write(combined.subarray(0, 4));
    input.write(combined.subarray(4, 9));
    expect(messages).toEqual([]);
    input.write(combined.subarray(9));
    expect(messages).toHaveLength(2);
    const decoded = messages[0] as { params: { expression: string; count: number; bad: unknown; nested: Record<string, unknown>[] } };
    expect(decoded.params.expression).toBe('💡\uD800');
    expect(Object.is(decoded.params.count, 0)).toBe(true);
    expect(decoded.params.bad).toBeNull();
    expect(Object.hasOwn(decoded.params.nested[0]!, '__proto__')).toBe(true);
    expect(decoded.params.nested[0]!['__proto__']).toBe('own');
    expect(messages[1]).toMatchObject({ id: 2, method: 'Browser.getVersion', params: {} });
    transport.close();
  });

  it('decodes CBOR binary tag 22 payloads as base64 strings', () => {
    const payload = Buffer.from([0xd6, 0x43, 0x61, 0x62, 0x63]);
    expect(decodeCborMessage(payload)).toBe('YWJj');
  });

  it('resumes writes in order when the browser drains its pipe', () => {
    const sent: Buffer[] = [];
    let release: () => void;
    const output = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, done) {
        sent.push(chunk);
        release = done;
      },
    });
    const transport = pipeTransport(new PassThrough(), output, 'cbor');
    for (const id of [1, 2, 3]) transport.send({ id, method: 'Browser.getVersion', params: {} });
    expect(sent).toHaveLength(1);
    release!();
    release!();
    release!();
    expect(sent.map((frame) => (decodeCborMessage(frame) as { id: number }).id)).toEqual([1, 2, 3]);
    transport.close();
  });

  it.each(['input', 'output'])('rejects pending work once on %s failure', async (side) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const connection = new Connection(pipeTransport(input, output, 'cbor'));
    const closed = vi.fn();
    connection.onClose(closed);
    const pending = connection.root.send('Browser.getVersion');
    (side === 'input' ? input : output).destroy(new Error('pipe failed'));
    await expect(pending).rejects.toThrow('connection closed');
    expect(input.destroyed && output.destroyed).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('closes the connection on a malformed CBOR envelope header', async () => {
    const input = new PassThrough();
    const connection = new Connection(pipeTransport(input, new PassThrough(), 'cbor'));
    const pending = connection.root.send('Browser.getVersion');
    input.write(Buffer.from('not-cbor'));
    await expect(pending).rejects.toThrow('connection closed');
    expect(connection.isClosed()).toBe(true);
  });

  it('ends each JSON message with a NUL, and reads messages split or joined across chunks', () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const written: Buffer[] = [];
    output.on('data', (chunk: Buffer) => written.push(chunk));
    const transport = pipeTransport(input, output, 'json');
    const received: unknown[] = [];
    transport.onMessage((message) => received.push(message));
    transport.send({ id: 1, method: 'Browser.getVersion', params: {} });
    expect(Buffer.concat(written).toString()).toBe('{"id":1,"method":"Browser.getVersion","params":{}}\0');
    input.write(Buffer.from('{"a":1}\0{"b":'));
    input.write(Buffer.from('"é"}\0'));
    expect(received).toEqual([{ a: 1 }, { b: 'é' }]);
    transport.close();
  });

  it.each([
    ['does not parse', '{"id":1,"result"\0'],
    ['has an error message that cannot become a string', '{"id":1,"error":{"message":{"toString":1}}}\0'],
  ])('closes the connection on a JSON frame that %s', async (_, frame) => {
    const input = new PassThrough();
    const connection = new Connection(pipeTransport(input, new PassThrough(), 'json'));
    const pending = connection.root.send('Browser.getVersion');
    input.write(frame);
    await expect(pending).rejects.toThrow('connection closed');
    expect(connection.isClosed()).toBe(true);
  });
});
