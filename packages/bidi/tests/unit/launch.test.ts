import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { launchBrowser } from '../../src/launch/launch.ts';

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-launch-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A stand-in for Firefox that prints its BiDi endpoint on `port` and then runs until it is killed. */
function fakeFirefox(name: string, port: number): string {
  const executable = path.join(root, name);
  writeFileSync(executable, `#!/bin/sh\necho "WebDriver BiDi listening on ws://127.0.0.1:${port}"\nexec sleep 30\n`);
  chmodSync(executable, 0o755);
  return executable;
}

/** Starts a TCP server on a free loopback port. */
async function listen(onConnection: (socket: Socket) => void): Promise<{ server: Server; port: number }> {
  const server = createServer(onConnection);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return { server, port: address.port };
}

const launch = (executable: string, timeoutMs: number) =>
  launchBrowser({ browser: 'firefox', executable, headed: false, args: [], env: { PATH: process.env.PATH }, timeoutMs, signal: new AbortController().signal });

describe.skipIf(process.platform === 'win32')("Firefox's BiDi handshake", () => {
  it('fails the launch with BROWSER_LAUNCH_FAILED when the endpoint refuses the connection', async () => {
    const { server, port } = await listen(() => undefined);
    await new Promise((resolve) => server.close(resolve));
    await expect(launch(fakeFirefox('refused', port), 10_000)).rejects.toMatchObject({ code: 'BROWSER_LAUNCH_FAILED', message: expect.stringContaining('failed to open') });
  });

  it('fails the launch within its timeout when the endpoint never answers the handshake', async () => {
    const sockets: Socket[] = [];
    let closed = 0;
    const { server, port } = await listen((socket) => {
      sockets.push(socket);
      socket.resume();
      socket.once('close', () => closed++);
    });
    try {
      await expect(launch(fakeFirefox('silent', port), 500)).rejects.toMatchObject({ code: 'BROWSER_LAUNCH_FAILED', message: expect.stringContaining('did not accept a BiDi connection') });
      // The handshake the launch gave up on is cut, not left open.
      expect(sockets.length).toBeGreaterThan(0);
      await expect.poll(() => closed).toBe(sockets.length);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
