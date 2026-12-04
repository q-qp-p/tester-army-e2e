import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { downloadAndExtract, type BuildRecord } from '../../src/install/builds.ts';

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-cancel-'));
const body = Buffer.from('an archive the stand-in tool never reads');
let server: Server;
let origin = '';
const savedPath = process.env.PATH;

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  process.env.PATH = savedPath;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('cancelling an install while it unpacks', () => {
  it('rejects with CANCELLED only once the unpacking tool has exited, then cleans up', async () => {
    // A stand-in for the zip tool that takes a while to stop when signalled, and says when it started and when it exited.
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    const started = path.join(root, 'started');
    const exited = path.join(root, 'exited');
    const tool = `#!/bin/sh\ntrap 'sleep 0.3; touch "${exited}"; exit 143' TERM\ntouch "${started}"\nwhile :; do sleep 0.05; done\n`;
    for (const name of ['ditto', 'unzip']) {
      writeFileSync(path.join(bin, name), tool);
      chmodSync(path.join(bin, name), 0o755);
    }
    process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
    const build: BuildRecord = {
      browser: 'chromium',
      product: 'Test Browser',
      version: '1.0.0',
      platform: 'test',
      url: `${origin}/browser.zip`,
      sha256: createHash('sha256').update(body).digest('hex'),
      size: body.length,
      archive: 'zip',
      executable: 'browser/bin/browser',
    };
    const cache = path.join(root, 'cache');
    const controller = new AbortController();
    const install = downloadAndExtract(build, cache, { log: () => undefined, signal: controller.signal });
    install.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000 });
    } finally {
      // Cancelled even when the tool never said it started, so no stand-in keeps looping after the test.
      controller.abort();
      // And settled before `afterAll` removes the files the tool is still using.
      await install.catch(() => undefined);
    }
    await expect(install).rejects.toMatchObject({ category: 'infrastructure', code: 'CANCELLED' });
    expect(existsSync(exited)).toBe(true);
    expect(readdirSync(cache).filter((name) => name.startsWith('.download-') || name.startsWith('.staging-'))).toEqual([]);
  });
});
