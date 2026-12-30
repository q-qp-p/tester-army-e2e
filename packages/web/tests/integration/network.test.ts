import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { testPage, driverOf, call, openHandle, startWorker, type Driver, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 30_000 });

describe('context.setNetwork', () => {
  let app: FixtureApp;
  let worker: AnyWorker;
  let handle: AnySurface;

  beforeAll(async () => {
    app = await startFixtureApp();
    ({ worker } = await startWorker({ app: { url: `${app.url}/` } }));
  });

  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    await app.close();
  });

  async function attempt(body: (browser: Driver) => Promise<void>): Promise<void> {
    const opened = await openHandle(worker);
    handle = opened.handle;
    try {
      await body(driverOf(handle, [], { action: 30_000, test: 30_000 }));
    } finally {
      await opened.close();
    }
  }

  async function reading(): Promise<{ onLine: boolean; answered: boolean }> {
    return (await testPage(handle)).evaluate(async () => ({
      onLine: navigator.onLine,
      answered: await fetch('/form', { cache: 'no-store' }).then((response) => response.ok, () => false),
    }));
  }

  const ONLINE = { onLine: true, answered: true };
  const OFFLINE = { onLine: false, answered: false };

  it('fails requests and navigations offline, on the open page at once, and restores them online', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      expect(await reading()).toEqual(ONLINE);
      const page = await testPage(handle);
      await page.evaluate(() => {
        const heard: string[] = [];
        const source = "onconnect = ({ ports: [port] }) => { port.onmessage = ({ data }) => fetch(data, { cache: 'no-store' }).then((response) => response.ok, () => false).then((ok) => port.postMessage(ok)); };";
        const shared = new SharedWorker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
        shared.port.start();
        const askShared = () => new Promise<boolean>((resolve) => {
          shared.port.addEventListener('message', ({ data }: MessageEvent<boolean>) => resolve(data), { once: true });
          shared.port.postMessage(new URL('/form', location.href).href, []);
        });
        Object.assign(window, { heard, askShared });
        for (const type of ['offline', 'online']) addEventListener(type, () => { heard.push(type); });
      });
      const askShared = () => page.evaluate(() => (window as unknown as { askShared: () => Promise<boolean> }).askShared());
      expect(await askShared()).toBe(true);
      await browser.setNetwork('offline');
      expect(await reading()).toEqual(OFFLINE);
      expect(await askShared()).toBe(false);
      expect(await page.evaluate(() => (window as unknown as { heard: string[] }).heard)).toEqual(['offline']);
      await browser.route('**/mocked', (route) => route.fulfill({ body: 'mocked' }));
      const mocked = await page.evaluate(() => fetch('/mocked').then((response) => response.text(), () => 'failed'));
      expect(mocked).toBe('mocked');
      await expect(browser.shown.navigate('/form')).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining("navigation failed: the browser is offline (context.setNetwork('offline'))"),
      });
      await browser.setNetwork('online');
      await browser.shown.navigate('/form');
      expect(await browser.shown.title()).toBe('Fixture Form');
      expect(await reading()).toEqual(ONLINE);
    });
  });

  it('reloads the offline error page and reports a route-aborted reload', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      await browser.setNetwork('offline');
      await expect(browser.shown.navigate('/form')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await browser.shown.reload();
      expect(await browser.shown.url()).toBe('chrome-error://chromewebdata/');
      await browser.setNetwork('online');
      await browser.route('**/form', (route) => route.abort());
      await expect(browser.shown.reload()).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining('a route aborted the request'),
      });
      await browser.unroute('**/form');
    });
  });

  it('leaves the HTTP cache to the browser, which answers from a fresh entry only', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      const page = await testPage(handle);
      const answered = (url: string) => page.evaluate((target) => fetch(target).then((response) => response.ok, () => false), url);
      expect(await answered('/fresh')).toBe(true);
      await browser.setNetwork('offline');
      expect({ fresh: await answered('/fresh'), stored: await answered('/') }).toEqual({
        fresh: true,
        stored: false,
      });
    });
  });

  it('leaves a connection that is already open alone: an event stream keeps delivering', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      const page = await testPage(handle);
      await page.evaluate(() => new Promise<void>((resolve) => {
        const ticks = { count: 0 };
        Object.assign(window, { ticks });
        new EventSource('/events').addEventListener('message', () => { ticks.count += 1; resolve(); });
      }));
      await browser.setNetwork('offline');
      const before = await page.evaluate(() => (window as unknown as { ticks: { count: number } }).ticks.count);
      await expect.poll(() => page.evaluate(() => (window as unknown as { ticks: { count: number } }).ticks.count)).toBeGreaterThan(before + 2);
      expect(await reading()).toEqual(OFFLINE);
    });
  });

  it('loads a document its service worker cached, where the worker\'s own request fails too', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/pwa');
      await (await testPage(handle)).evaluate(() => (window as unknown as { controlled: Promise<boolean> }).controlled);
      await browser.setNetwork('offline');
      await browser.shown.reload();
      expect(await browser.shown.title()).toBe('Fixture PWA');
      expect(await reading()).toEqual(OFFLINE);
    });
  });

  it('holds through a restart, a context reset, and on a tab opened after, for the rest of the handle', async () => {
    await attempt(async (browser) => {
      await browser.setNetwork('offline');
      await expect(browser.shown.navigate('/')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect(handle.openApp({ restart: true }, operation())).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect(browser.shown.navigate('/')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await handle.reset(operation());
      await expect(browser.shown.navigate('/')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await browser.shown.navigate('about:blank');
      await handle.screens.focus(await handle.screens.open!(operation()), operation());
      await expect(browser.shown.navigate('/')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await browser.setNetwork('online');
      await browser.shown.navigate('/');
      expect(await reading()).toEqual(ONLINE);
      await browser.setNetwork('offline');
    });
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      expect(await reading()).toEqual(ONLINE);
    });
  });

  it('refuses a state other than online and offline, changing nothing', async () => {
    await attempt(async (browser) => {
      await browser.shown.navigate('/');
      for (const state of ['slow-3g', true, undefined]) {
        await expect(browser.setNetwork(state as 'offline')).rejects.toThrow(expect.objectContaining({
          code: 'INVALID_ARGUMENT',
          message: `context.setNetwork takes "online" or "offline", got ${JSON.stringify(state)}`,
        }));
      }
      expect(await reading()).toEqual(ONLINE);
    });
  });
});
