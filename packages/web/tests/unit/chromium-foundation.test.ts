import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { decodeCborMessage, encodeCborMessage } from '../../src/chromium/cdp/cbor.ts';
import { Connection, pipeTransport, ProtocolError, type Transport } from '../../src/chromium/cdp/connection.ts';
import { Keyboard, Mouse } from '../../src/chromium/cdp/input.ts';
import { openCdpSocket } from '../../src/chromium/cdp/socket.ts';
import { clockControl } from '../../src/chromium/in-page/clock.ts';
import { connectChromium, launchChromium, type LaunchedChromium } from '../../src/chromium/launch.ts';
import { ChromiumConnection } from '../../src/chromium/shared-browser.ts';
import { importStorageState } from '../../src/chromium/storage.ts';
import { TargetRouter } from '../../src/chromium/targets.ts';
import { call, openHandle, startWorker } from '../helpers/harness.ts';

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

describe('Chromium debugging pipe', () => {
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

  it('launches a local browser on the pipe without a debugging port', async () => {
    const browser = await launchChromium({
      headed: false, chromiumSandbox: false, timeoutMs: 20_000,
      launch: { args: ['--enable-automation', '--remote-debugging-port=0', '--disable-features=Translate,ExtraFeature', '--disable-features=AnotherFeature'] },
    });
    try {
      const { arguments: args } = await browser.connection.root.send('Browser.getBrowserCommandLine');
      expect(args).toContain('--remote-debugging-pipe=cbor');
      expect(args.some((arg) => arg.startsWith('--remote-debugging-port'))).toBe(false);
      const disabled = args.filter((arg) => arg.startsWith('--disable-features='));
      expect(disabled).toHaveLength(1);
      const features = disabled[0]!.slice('--disable-features='.length).split(',');
      expect(features).toEqual(expect.arrayContaining(['PaintHolding', 'ExtraFeature', 'AnotherFeature']));
      expect(features.filter((name) => name === 'Translate')).toHaveLength(1);
      expect(browser.version).toMatch(/^\d+\./);
    } finally {
      await browser.close();
    }
    expect(browser.isConnected()).toBe(false);
  });
});

it('reports history changes during script startup after the engine navigation committed', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/script.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<script async src="/script.js"></script>
      <script>window.onload = () => history.replaceState({}, '', '/ready');</script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('expected a TCP port');
    const origin = `http://127.0.0.1:${address.port}`;
    const { worker } = await startWorker({ app: { url: origin } });
    try {
      const { handle, events } = await openHandle(worker);
      await handle.navigate({ url: origin }, call());
      await expect.poll(() => events.filter((event) => event.type === 'navigation')).toEqual([
        { type: 'navigation', line: `navigated to ${origin}/ready` },
      ]);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  } finally {
    server.close();
  }
});

describe('Chromium watchdog', () => {
  const entry = fileURLToPath(new URL('../../src/chromium/watchdog.ts', import.meta.url));

  function cleanup(platform: 'win32' | 'darwin', starts: string[], input = '') {
    return execFileSync(process.execPath, ['--input-type=module', '-e', `
      import child from 'node:child_process';
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { pathToFileURL } from 'node:url';
      const starts = ${JSON.stringify(starts)};
      Object.defineProperty(process, 'platform', { value: '${platform}' });
      child.spawnSync = (command, args) => {
        if (command === 'taskkill') process.stdout.write(args.join(' '));
        if (command === 'powershell.exe' && !args.at(-1).includes('(Get-Process -Id 123).StartTime.ToFileTimeUtc()')) throw Error('bad start time query');
        return { status: 0, stdout: starts.shift() ?? '' };
      };
      process.kill = (pid, signal) => process.stdout.write(pid + ' ' + signal);
      fs.rmSync = () => {};
      syncBuiltinESMExports();
      await import(pathToFileURL(process.argv[1]));
    `, entry, '123', 'profile'], { input, encoding: 'utf8', timeout: 5000 });
  }

  it('kills the Windows tree only when start time verifies ownership', () => {
    expect(cleanup('win32', ['100', '100'])).toBe('/PID 123 /T /F');
    expect(cleanup('win32', [])).toBe('');
    expect(cleanup('win32', ['100'])).toBe('');
    expect(cleanup('win32', ['100', '101'])).toBe('');
    expect(cleanup('win32', [], 'exited\n')).toBe('');
  });

  it('kills leftover POSIX helpers after a verified group leader disappears', () => {
    expect(cleanup('darwin', ['100'])).toBe('-123 SIGKILL');
    expect(cleanup('darwin', [])).toBe('');
    expect(cleanup('darwin', ['100', '101'])).toBe('');
    expect(cleanup('darwin', ['100'], 'released\n')).toBe('');
  });
});

describe('shared Chromium browser', () => {
  function launch() {
    const { connection } = wire();
    let release!: (browser: LaunchedChromium) => void;
    const pending = new Promise<LaunchedChromium>((resolve) => { release = resolve; });
    const close = vi.fn(async () => connection.close());
    const open = vi.fn((_signal: AbortSignal) => pending);
    const browser = { connection, browser: 'chromium' as const, version: '1', close, isConnected: () => !connection.isClosed(), onDisconnect: () => () => {} };
    return { open, close, browser, finish: () => release(browser) };
  }

  it('keeps the launch alive when the first caller cancels', async () => {
    const shared = new ChromiumConnection(null);
    const first = new AbortController();
    const { open, finish, browser } = launch();
    const canceled = shared.acquire(open, first.signal);
    const second = shared.acquire(open, call().signal);
    first.abort();
    await expect(canceled).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]![0].aborted).toBe(false);
    finish();
    await expect(second).resolves.toBe(browser);
    await shared.dispose();
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it('shares disposal and waits for a late browser to close, including a close failure', async () => {
    const shared = new ChromiumConnection(null);
    const { open, finish, close } = launch();
    let fail!: (error: Error) => void;
    close.mockReturnValue(new Promise<void>((_, reject) => { fail = reject; }));
    const acquiring = shared.acquire(open, call().signal);
    const disposing = shared.dispose();
    expect(shared.dispose()).toBe(disposing);
    expect(open.mock.calls[0]![0].aborted).toBe(true);
    finish();
    await expect(acquiring).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(close).toHaveBeenCalledOnce();
    fail(new Error('close failed'));
    await expect(disposing).rejects.toThrow('close failed');
  });
});

describe('storage target lifecycle', () => {
  it('refuses a conflicting owner and releases the original one', () => {
    const { connection } = wire();
    const router = TargetRouter.of(connection);
    const release = router.own('context', () => {});
    expect(() => router.own('context', () => {})).toThrow('already has an owner');
    release();
    router.own('context', () => {})();
    connection.close();
  });

  it.each([['auto-attach', 'abort'], ['navigation', 'disconnect']])('ends an import still waiting for %s on %s', async (phase, reason) => {
    const { connection, commands } = wire(() => ({ result: { targetId: 'seed', sessionId: 'storage' } }));
    const controller = new AbortController();
    const importing = importStorageState(connection, 'context', {
      cookies: [], origins: [{ origin: 'https://app.test', localStorage: [{ name: 'key', value: 'private' }] }],
    }, phase === 'auto-attach' ? TargetRouter.of(connection) : undefined, controller.signal);
    await vi.waitFor(() => expect(commands.at(-1)?.method).toBe(phase === 'auto-attach' ? 'Target.createTarget' : 'Page.navigate'));
    if (reason === 'abort') controller.abort();
    else connection.close();
    await expect(importing).rejects.toMatchObject({ code: reason === 'abort' ? 'CANCELLED' : 'SESSION_INVALID' });
    const close = expect.objectContaining({ method: 'Target.closeTarget', params: { targetId: 'seed' } });
    expect(commands.slice(-1).filter(({ method }) => method === 'Target.closeTarget')).toEqual(reason === 'abort' ? [close] : []);
    connection.close();
  });
});

describe('browser connection', () => {
  it('passes headers to both hops and closes only the client when detaching', async () => {
    const seen: unknown[] = [];
    const server = createServer((req, res) => {
      seen.push([req.url, req.headers.authorization]);
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://${req.headers.host}/browser` }));
    });
    const sockets = new WebSocketServer({ server });
    sockets.on('connection', (socket, req) => {
      seen.push([req.url, req.headers.authorization]);
      socket.on('message', (raw) => {
        const message: Command = JSON.parse(raw.toString());
        seen.push(message.method);
        const response = req.url === '/error' ? { error: { message: req.headers.authorization } } : { result: { product: 'Chrome/159.1' } };
        socket.send(JSON.stringify({ id: message.id, ...response }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('expected a TCP port');
      const endpoint = `http://127.0.0.1:${address.port}/prefix/?id=1`;
      const browser = await connectChromium({ endpoint, headers: { Authorization: 'example' } }, { timeoutMs: 3000 });
      expect(browser.version).toBe('159.1');
      expect(browser.isConnected()).toBe(true);
      const disconnected = vi.fn();
      browser.onDisconnect(disconnected);
      await browser.close();
      expect(disconnected).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([['/prefix/json/version?id=1', 'example'], ['/browser', 'example'], 'Browser.getVersion']);
      const refused = connectChromium({ endpoint: `ws://127.0.0.1:${address.port}/error`, headers: { Authorization: 'private-credential' } }, { timeoutMs: 3000 });
      await expect(refused).rejects.toThrow(/^CDP connection failed/);
      await expect(refused).rejects.not.toHaveProperty('cause');
      await expect(refused).rejects.toMatchObject({ stack: expect.not.stringContaining('private-credential') });
    } finally {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.close();
    }
  });

  it('tells the browsers apart by the product they answer with, and completes the Safari agent WebKit cuts short', async () => {
    const short = 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko)';
    let product = '';
    let userAgent: string | undefined = short;
    const sockets = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    sockets.on('connection', (socket) => socket.on('message', (raw) => {
      const { id }: Command = JSON.parse(raw.toString());
      socket.send(JSON.stringify({ id, result: { product, userAgent } }));
    }));
    await once(sockets, 'listening');
    try {
      const { port } = sockets.address() as { port: number };
      const identified: unknown[] = [];
      for (product of ['Firefox/161.0.1', 'WebKit/624.1.2', 'HeadlessChrome/159.0.1', 'Lightpanda/1.0']) {
        const browser = await connectChromium({ endpoint: `ws://127.0.0.1:${port}/browser` }, { timeoutMs: 3_000 });
        identified.push([browser.browser, browser.version, browser.userAgent]);
        await browser.close();
      }
      expect(identified).toEqual([
        ['firefox', '161.0.1', undefined], ['webkit', '624.1.2', `${short} Version/26.0 Safari/605.1.15`], ['chromium', '159.0.1', undefined], ['chromium', '1.0', undefined],
      ]);
      for ([product, userAgent] of [['WebKit/624.1.2', `${short} Version/18.0 Safari/605.1.15`], ['WebKit/624.1.2', undefined]] as const) {
        const browser = await connectChromium({ endpoint: `ws://127.0.0.1:${port}/browser` }, { timeoutMs: 3_000 });
        expect(browser.userAgent).toBeUndefined();
        await browser.close();
      }
    } finally {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
    }
  });

  it('refuses a discovered WebSocket on a different host before sending handshake headers', async () => {
    const destination = createServer();
    const upgrade = vi.fn();
    destination.on('upgrade', upgrade);
    destination.listen(0, '127.0.0.1');
    await once(destination, 'listening');
    const remote = destination.address();
    if (!remote || typeof remote === 'string') throw new Error('expected a TCP port');
    const server = createServer((_req, res) => {
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${remote.port}/browser` }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('expected a TCP port');
      const endpoint = `http://127.0.0.1:${address.port}`;
      const failed = openCdpSocket({ endpoint, headers: { authorization: 'private' } }, { timeoutMs: 1000 });
      await expect(failed).rejects.toThrow(/^CDP connection failed/);
      await expect(failed).rejects.not.toHaveProperty('cause');
      expect(upgrade).not.toHaveBeenCalled();
    } finally {
      destination.close();
      server.close();
    }
  });

  it('redacts malformed URLs and abort reasons including the original error chain', async () => {
    const headers = { authorization: 'token' };
    for (const signal of [undefined, AbortSignal.abort(new Error('token'))]) {
      const failed = openCdpSocket({ endpoint: 'token', headers }, { timeoutMs: 1000, signal });
      await expect(failed).rejects.toThrow(/^CDP connection failed/);
      await expect(failed).rejects.not.toHaveProperty('cause');
      await expect(failed).rejects.toMatchObject({ stack: expect.not.stringContaining('token') });
    }
  });

  it('bounds discovery and cancels a stalled handshake', async () => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('expected a TCP port');
      const host = `127.0.0.1:${address.port}`;
      await expect(openCdpSocket({ endpoint: `http://${host}` }, { timeoutMs: 30 })).rejects.toMatchObject({ name: 'TimeoutError' });
      const controller = new AbortController();
      server.once('request', () => controller.abort());
      await expect(openCdpSocket({ endpoint: `ws://${host}` }, { timeoutMs: 3000, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('unwraps undici fetch network causes to a non-empty error when no custom headers are set', async () => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('expected a TCP port');
    const port = address.port;
    server.close();
    await once(server, 'close');
    const err = await openCdpSocket({ endpoint: `http://127.0.0.1:${port}` }, { timeoutMs: 2000 }).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toBe('');
    expect((err as Error).message).not.toBe('fetch failed');
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      const agg = new AggregateError([new Error('connect ECONNREFUSED ::1:9222'), new Error('connect ETIMEDOUT 127.0.0.1:9222')], '');
      throw new TypeError('fetch failed', { cause: agg });
    }) as typeof globalThis.fetch;
    try {
      await expect(openCdpSocket({ endpoint: `http://localhost:${port}` }, { timeoutMs: 2000 })).rejects.toThrow('connect ECONNREFUSED ::1:9222; connect ETIMEDOUT 127.0.0.1:9222');
      await expect(openCdpSocket({ endpoint: `http://localhost:${port}`, headers: { Authorization: 'secret' } }, { timeoutMs: 2000 })).rejects.toThrow(/^CDP connection failed/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('CDP input', () => {
  it('distinguishes physical, numeric keypad, literal plus, and Unicode keys', async () => {
    const { commands, connection } = wire(() => ({}));
    const keyboard = new Keyboard(connection.root);
    for (const key of ['Enter', 'Digit5', 'NumpadEnter', 'Shift+Numpad1', 'ControlOrMeta+KeyA', 'Shift++', '😀']) await keyboard.press(key);
    const keys = commands.map(({ params }) => params).filter(({ type }) => type !== 'keyUp');
    expect(keys).toContainEqual(expect.objectContaining({ code: 'Digit5', text: '5' }));
    expect(keys).toContainEqual(expect.objectContaining({ code: 'NumpadEnter', isKeypad: true, key: 'Enter' }));
    expect(keys).toContainEqual(expect.objectContaining({ code: 'Numpad1', modifiers: 8, text: '1', windowsVirtualKeyCode: 97 }));
    expect(keys).toContainEqual(expect.objectContaining({ code: 'KeyA', modifiers: process.platform === 'darwin' ? 4 : 2, text: '' }));
    expect(keys).toContainEqual(expect.objectContaining({ code: 'Equal', text: '+' }));
    expect(keys).toContainEqual(expect.objectContaining({ code: '', text: '😀' }));
    const chordStart = commands.length;
    await keyboard.press('++ArrowRight');
    expect(commands.slice(chordStart).map(({ params }) => `${String(params.type)} ${String(params.key)}`)).toEqual(['keyDown +', 'rawKeyDown ArrowRight', 'keyUp ArrowRight', 'keyUp +']);
    await keyboard.type('a💡');
    expect(commands.at(-1)).toMatchObject({ method: 'Input.insertText', params: { text: '💡' } });
  });

  it.each(['KeyA', 'KeyB'])('does not release a newer hold on %s when a cancelled chord unwinds', async (key) => {
    const abort = new AbortController();
    let hold: Promise<void> | undefined;
    const { commands, connection } = wire(({ params }) => {
      if (params.code === 'KeyB' && params.type === 'keyDown' && !abort.signal.aborted) {
        abort.abort();
        hold = keyboard.down(key);
      }
      return {};
    });
    const keyboard = new Keyboard(connection.root);
    await expect(keyboard.press('KeyA+KeyB', { signal: abort.signal })).rejects.toThrow('aborted');
    await hold;
    expect(commands.filter(({ params }) => params.type === 'keyUp').map(({ params }) => params.code)).toEqual([key === 'KeyA' ? 'KeyB' : 'KeyA']);
    await keyboard.down(key);
    expect(commands.at(-1)?.params).toMatchObject({ code: key, autoRepeat: true });
  });

  it('unwinds cancelled clicks and failed chords while preserving earlier holds', async () => {
    const abort = new AbortController();
    const { commands, connection } = wire(({ params }) => {
      if (params.type === 'mousePressed') abort.abort();
      return params.code === 'KeyA' ? { error: { code: -1, message: 'failed' } } : {};
    });
    const keyboard = new Keyboard(connection.root);
    const mouse = new Mouse(connection.root, keyboard);
    await keyboard.down('Shift');
    await expect(mouse.click(2, 3, { modifiers: ['Alt', 'Shift'], signal: abort.signal })).rejects.toThrow();
    expect(commands.map(({ params }) => params)).toContainEqual(expect.objectContaining({ type: 'mouseReleased', buttons: 0, modifiers: 9 }));
    await expect(keyboard.press('Control+KeyB+KeyA')).rejects.toThrow('failed');
    expect(commands.at(-2)?.params).toMatchObject({ type: 'keyUp', code: 'KeyB', modifiers: 10 });
    await mouse.move(10, 7, { steps: 2 });
    expect(commands.at(-2)?.params).toMatchObject({ type: 'mouseMoved', x: 6, y: 5, buttons: 0, modifiers: 8 });
    await keyboard.held.release();
    await mouse.wheel(0, 20);
    expect(commands.at(-1)?.params).toMatchObject({ type: 'mouseWheel', deltaY: 20, modifiers: 0, buttons: 0 });
  });

  it('waits for a late Input.dragIntercepted event when the drag probe confirms dragstart', async () => {
    const { commands, emit, connection } = wire(({ method, params }) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') {
        setTimeout(() => {
          emit({ method: 'Input.dragIntercepted', params: { data: { items: [], dragOperationsMask: 1 } } });
        }, 20);
      }
      return {};
    });
    const keyboard = new Keyboard(connection.root);
    let armed = false;
    const mouse = new Mouse(connection.root, keyboard, keyboard.held, {
      arm: async () => { armed = true; },
      finish: async () => {
        expect(armed).toBe(true);
        armed = false;
        return true;
      },
      cancel: async () => { armed = false; },
    });
    await mouse.downAt(10, 10);
    await mouse.move(30, 30);
    await mouse.move(60, 60);
    await mouse.up();
    const dragTypes = commands
      .filter(({ method }) => method === 'Input.dispatchDragEvent')
      .map(({ params }) => ({ type: params.type, x: params.x, y: params.y }));
    expect(dragTypes).toEqual([
      { type: 'dragEnter', x: 30, y: 30 },
      { type: 'dragOver', x: 60, y: 60 },
      { type: 'drop', x: 60, y: 60 },
    ]);
  });
});

function clockPage(now: () => number = () => 0) {
  const context = createContext({ MessageChannel, setTimeout, clearTimeout, requestAnimationFrame: setTimeout, cancelAnimationFrame: clearTimeout, performance: { now } });
  const read = (expression: string): unknown => runInContext(expression, context);
  read(`globalThis.window = globalThis; (${clockControl.toString()})();`);
  const apply = (method: string, ms: number) => read(`(${clockControl.toString()})(${JSON.stringify({ method, ms })})`);
  return { read, apply };
}

describe('serialized page clock', () => {
  it('visits nested deadlines, jumps intervals once and leaves native waits available', async () => {
    const { read, apply } = clockPage();
    await apply('install', 100);
    await apply('pauseAt', 200);
    read(`globalThis.out = []; setInterval(() => out.push(Date.now()), 10);
      setTimeout(() => Promise.resolve().then(() => setTimeout(() => out.push(+new Date()), 2)), 12);
      requestAnimationFrame(t => out.push(t)); requestIdleCallback(() => out.push('idle'), {timeout: 8})`);
    await apply('runFor', 30);
    expect(read('out')).toEqual(['idle', 210, 112, 214, 220, 230]);
    await apply('setSystemTime', 500);
    await apply('fastForward', 1000);
    expect(read('out.slice(-2)')).toEqual([230, 1500]);
    expect(read('performance.now()')).toBe(1130);
    await read('new Promise(resolve => __pwClock.builtins.setTimeout(resolve, 0))');
    expect(read('__pwClock.controller.countTimers()')).toBe(1);
    expect(() => apply('pauseAt', 100)).toThrow("before the clock's current time");
  });

  it('starts performance.now() at install, in step with Date, however long the page ran before', async () => {
    let real = 0.4;
    const { read, apply } = clockPage(() => real);
    real = 3.2;
    await apply('install', 1000);
    await apply('pauseAt', 11_000);
    expect(read('[performance.now(), Date.now()]')).toEqual([10_000, 11_000]);
  });

  it('keeps the delay of a timer set before an install that follows runFor', async () => {
    const { read, apply } = clockPage();
    await apply('runFor', 60_000);
    read('globalThis.out = []; setTimeout(() => out.push(Date.now()), 100)');
    await apply('install', 1000);
    await apply('runFor', 150);
    expect(read('out')).toEqual([1100]);
  });

  it('cancels every callback kind and resumes native ticking after a pause', async () => {
    const { read, apply } = clockPage();
    await apply('pauseAt', 100);
    read(`const fail = () => { throw new Error('cancelled callback ran'); };
      clearTimeout(setTimeout(fail, 10)); clearInterval(setInterval(fail, 10));
      cancelAnimationFrame(requestAnimationFrame(fail)); cancelIdleCallback(requestIdleCallback(fail));`);
    await apply('runFor', 50);
    expect(read('__pwClock.controller.countTimers()')).toBe(0);
    await apply('resume', 0);
    await read('new Promise(resolve => setTimeout(resolve, 0))');
  });

  it('finishes a run after a timer throws and holds wall time while timers run', async () => {
    const { read, apply } = clockPage();
    await apply('pauseAt', 100);
    read('setTimeout(() => { throw new Error("boom"); }, 5)');
    await expect(apply('runFor', 10)).rejects.toThrow('boom');
    expect(read('Date.now()')).toBe(110);
    await apply('setFixedTime', 700);
    await apply('resume', 0);
    await read('new Promise(resolve => setTimeout(resolve, 0))');
    expect(read('[Date.now(), +new Date(), +new Date(0)]')).toEqual([700, 700, 0]);
  });
});
