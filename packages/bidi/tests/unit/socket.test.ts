import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { openSocket } from '../../src/protocol/socket.ts';

/** A server that takes the TCP connection and never answers the WebSocket handshake, so the client stays connecting. */
async function silentServer(): Promise<{ server: Server; url: string }> {
  const server = createServer((socket) => connections.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return { server, url: `ws://127.0.0.1:${address.port}/session` };
}

const servers: Server[] = [];
const connections: Socket[] = [];
afterEach(async () => {
  for (const socket of connections.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('openSocket', () => {
  it('rejects at once on a signal aborted before it starts', async () => {
    const controller = new AbortController();
    controller.abort(new Error('the launch was cancelled'));
    await expect(openSocket('ws://127.0.0.1:9/session', controller.signal)).rejects.toThrow('the launch was cancelled');
  });

  it('rejects, with no unhandled error, when aborted during the handshake', async () => {
    const { server, url } = await silentServer();
    servers.push(server);
    const controller = new AbortController();
    const opening = openSocket(url, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort(new Error('the launch was cancelled'));
    await expect(opening).rejects.toThrow('the launch was cancelled');
    // The handshake's own error lands a tick after the abort; an unhandled one fails the run.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});
