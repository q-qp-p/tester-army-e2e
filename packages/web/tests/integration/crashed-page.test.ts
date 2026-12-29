import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression, NodeRef } from '@e2e-dev/core/engine';
import { call, chromiumOf, driverOf, openHandle, startWorker, type AnyWorker, type Driver, type OpenedHandle } from '../helpers/harness.ts';

const PAGES: Readonly<Record<string, string>> = {
  '/analytics': '<!doctype html><title>Analytics</title><h1>Analytics</h1><button onclick="while (true) {}">Export everything</button>',
  '/tickets': '<!doctype html><title>Tickets</title><h1>Tickets</h1>',
};

function byRole(role: string, name: string): LocatorExpression {
  return {
    kind: 'query',
    query: { kind: 'role', value: { kind: 'string', value: role, exact: true }, name: { kind: 'string', value: name, exact: true } },
  };
}

const CRASHED = { code: 'ENGINE_FAILURE', message: expect.stringContaining('the page crashed') };

describe('a crashed tab', () => {
  let server: Server;
  let origin: string;
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let browser: Driver;

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(PAGES[request.url ?? ''] ?? '<!doctype html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ({ worker } = await startWorker({ app: { url: `${origin}/` } }));
  });

  afterAll(async () => {
    try {
      await worker?.dispose({ signal: AbortSignal.timeout(10_000) });
    } finally {
      server?.closeAllConnections();
      await new Promise((resolve) => server?.close(resolve));
    }
  });

  afterEach(async () => {
    await opened?.close();
  });

  async function open(path: string): Promise<void> {
    opened = await openHandle(worker);
    browser = driverOf(opened.handle, [], { action: 5_000, test: 10_000 });
    await browser.shown.navigate(path);
  }

  async function crash(): Promise<void> {
    const { session } = chromiumOf(opened.handle).target(undefined).page;
    const crashed = new Promise<void>((resolve) => {
      session.on('Inspector.targetCrashed', () => resolve());
    });
    void session.send('Page.crash').catch(() => undefined);
    await crashed;
  }

  it('fails calls at once until a navigation or a reload recovers it', async () => {
    await open('/analytics');
    const [button] = await opened.handle.locate(byRole('button', 'Export everything'), call());
    await browser.route('**/report', (route) => route.abort());
    await crash();
    await expect(browser.shown.evaluate(() => 1)).rejects.toMatchObject(CRASHED);
    await expect(browser.shown.title()).rejects.toMatchObject(CRASHED);
    await expect(opened.handle.locate(byRole('heading', 'Analytics'), call())).rejects.toMatchObject(CRASHED);
    await expect(opened.handle.perform(button!.ref as NodeRef, { kind: 'tap' }, call())).rejects.toMatchObject(CRASHED);
    await expect(browser.shown.keyboard.press('Tab')).rejects.toMatchObject(CRASHED);
    await expect(browser.shown.mouse.move(1, 1)).rejects.toMatchObject(CRASHED);
    await expect(browser.route('**/export', (route) => route.abort())).rejects.toMatchObject(CRASHED);
    await expect(browser.unroute('**/report')).rejects.toMatchObject(CRASHED);
    await expect(browser.unrouteAll()).rejects.toMatchObject(CRASHED);
    await expect(browser.emulateMedia({ colorScheme: 'dark' })).rejects.toMatchObject(CRASHED);
    await expect(browser.addInitScript('window.seen = true')).rejects.toMatchObject(CRASHED);
    await expect(browser.clock.install()).rejects.toMatchObject(CRASHED);
    await expect(browser.setNetwork('offline')).rejects.toMatchObject(CRASHED);
    await expect(opened.handle.storage!.get(call())).rejects.toMatchObject(CRASHED);

    await browser.shown.navigate('/tickets');
    expect(await opened.handle.locate(byRole('heading', 'Tickets'), call())).toHaveLength(1);

    await crash();
    await browser.shown.reload();
    expect(await opened.handle.locate(byRole('heading', 'Tickets'), call())).toHaveLength(1);
  });

  it('fails a tap whose click the renderer crashes in as one that may have reached the app', async () => {
    await open('/analytics');
    const [button] = await opened.handle.locate(byRole('button', 'Export everything'), call());
    const tap = opened.handle.perform(button!.ref as NodeRef, { kind: 'tap' }, call());
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await crash();
    await expect(tap).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.stringContaining('the page crashed') });
  });
});
