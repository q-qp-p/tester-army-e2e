import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CookieFilter } from '../../src/browser.ts';
import { testPage, type TestPage, driverOf, openHandle, startWorker, type OpenedHandle, type Driver, type AnyWorker } from '../helpers/harness.ts';

function startServer(): Promise<{ server: Server; port: number }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>Cookies</title>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

describe('context.clearCookies', () => {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-clear-cookies-'));
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let server: Server;
  let origin: string;
  let page: TestPage;
  let browser: Driver;

  beforeAll(async () => {
    const started = await startServer();
    server = started.server;
    origin = `http://127.0.0.1:${started.port}`;
    ({ worker } = await startWorker({ app: { url: `${origin}/` } }, { projectRoot }));
  });

  beforeEach(async () => {
    opened = await openHandle(worker);
    page = await testPage(opened.handle);
    await page.goto(`${origin}/`);
    browser = driverOf(opened.handle);
    await browser.setCookies([
      { name: 'session', value: 'root', domain: '127.0.0.1', path: '/', httpOnly: true },
      { name: 'session', value: 'admin', domain: '127.0.0.1', path: '/admin', httpOnly: true },
      { name: 'session-id', value: 'x', domain: '127.0.0.1', path: '/' },
      { name: 'language', value: 'en', domain: '127.0.0.1', path: '/' },
    ]);
  });

  afterEach(async () => {
    await opened.close();
  });

  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(5_000) });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(projectRoot, { recursive: true, force: true });
  });

  const remaining = async (): Promise<string[]> =>
    (await browser.cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).toSorted();

  it.each<[string, CookieFilter, string[]]>([
    ['combines filters', { name: 'session', path: '/admin' }, ['language=en', 'session-id=x', 'session=root']],
    ['matches a string exactly', { name: 'session' }, ['language=en', 'session-id=x']],
    ['matches a RegExp', { name: /^session/ }, ['language=en']],
    ['clears HttpOnly cookies by domain', { domain: '127.0.0.1', path: /^\/admin$/ }, ['language=en', 'session-id=x', 'session=root']],
  ])('%s', async (_name, filter, expected) => {
    await browser.clearCookies(filter);
    expect(await remaining()).toEqual(expected);
  });

  it('clears a nameless cookie a filter matches along with the named ones', async () => {
    await browser.setCookies([{ name: '', value: 'legacy-session', domain: '127.0.0.1', path: '/', httpOnly: true }]);
    expect(await remaining()).toContain('=legacy-session');
    await browser.clearCookies({ name: /^(?:|session)$/ });
    expect(await remaining()).toEqual(['language=en', 'session-id=x']);
  });

  it('clears a cookie whose path has a space', async () => {
    await page.evaluate(() => {
      document.cookie = 'spaced=1; path=/My App';
    });
    expect(await remaining()).toContain('spaced=1');
    await browser.clearCookies({ name: 'spaced' });
    expect(await remaining()).toEqual(['language=en', 'session-id=x', 'session=admin', 'session=root']);
  });

  it('clears every cookie without options and keeps page storage', async () => {
    await page.evaluate(() => {
      localStorage.setItem('preference', 'kept');
      sessionStorage.setItem('tab', 'kept');
    });
    await browser.clearCookies();
    expect(await remaining()).toEqual([]);
    expect(await page.evaluate(() => [localStorage.getItem('preference'), sessionStorage.getItem('tab')])).toEqual(['kept', 'kept']);
  });

  it('refuses an unknown filter and a value that is not a string or RegExp, clearing nothing', async () => {
    const refused = expect.objectContaining({ code: 'INVALID_ARGUMENT' });
    await expect(browser.clearCookies({ url: origin } as unknown as CookieFilter)).rejects.toEqual(refused);
    await expect(browser.clearCookies({ name: 1 } as unknown as CookieFilter)).rejects.toEqual(refused);
    expect(await remaining()).toHaveLength(4);
  });
});
