import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EngineDisposeOptions } from '@e2e-dev/core/engine';
import { web } from '../../src/index.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { driverOf, call, openHandle, startWorker } from '../helpers/harness.ts';

function cleanup(): EngineDisposeOptions {
  return { signal: AbortSignal.timeout(30_000) };
}

const operation = () => call({ timeoutMs: 30_000 });

describe('web engine over CDP', () => {
  let app: FixtureApp;
  let chrome: RemoteChrome;

  beforeAll(async () => {
    app = await startFixtureApp();
    chrome = await launchRemoteChrome(['--enable-features=MemoryConsumerModeOverrides:BackForwardCache/disabled']);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (chrome !== undefined) await closeRemoteChrome(chrome);
  });

  it('attaches to the remote, drives a context, and detaches on dispose without killing it', async () => {
    let resolved = 0;
    const engine = web({
      app: { url: app.url },
      connect: {
        cdpEndpoint: () => {
          resolved += 1;
          return chrome.endpoint;
        },
      },
    });

    const { worker } = await startWorker(engine);
    expect(resolved).toBe(1);

    try {
      const { handle, close } = await openHandle(worker);
      await handle.navigate({ url: `${app.url}/` }, operation());
      const headings = await handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } },
        operation(),
      );
      expect(headings[0]?.name).toBe('Home');
      expect((await handle.observe({}, operation())).location).toBe(`${app.url}/`);
      await close();
    } finally {
      await worker.dispose(cleanup());
    }

    expect(chrome.proc.exitCode).toBeNull();
  }, 60_000);

  it('traverses same-document and cached history on the remote and refuses forward at the end', async () => {
    const { worker } = await startWorker({ app: { url: app.url }, connect: { cdpEndpoint: () => chrome.endpoint } });
    try {
      const { handle, close } = await openHandle(worker);
      const browser = driverOf(handle, [], { action: 30_000, test: 30_000 });
      await browser.shown.navigate('/');
      await browser.shown.evaluate(() => {
        history.pushState({}, '', '/next');
        return null;
      });
      await handle.back(operation());
      expect(await browser.shown.url()).toBe(`${app.url}/`);
      await browser.shown.forward();
      expect(await browser.shown.url()).toBe(`${app.url}/next`);
      await expect(browser.shown.forward()).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: 'the tab has no page to go forward to' });
      expect(await browser.shown.url()).toBe(`${app.url}/next`);

      await browser.shown.navigate('/form#section');
      await browser.shown.evaluate(() => {
        Reflect.set(window, 'marker', 'form');
        const host = document.createElement('div');
        document.body.append(host);
        host.attachShadow({ mode: 'closed' }).innerHTML = '<button>Closed pay</button>';
        return null;
      });
      await browser.shown.navigate('/login');
      await browser.shown.evaluate("window.marker = 'login'");
      await browser.shown.back();
      expect(await browser.shown.url()).toBe(`${app.url}/form#section`);
      expect(await browser.shown.evaluate('window.marker')).toBe('form');
      const closed = await handle.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Closed pay', exact: true } } }, operation());
      expect(closed.map((node) => node.name)).toEqual(['Closed pay']);
      await browser.shown.forward();
      expect(await browser.shown.url()).toBe(`${app.url}/login`);
      expect(await browser.shown.evaluate('window.marker')).toBe('login');
      await close();
    } finally {
      await worker.dispose(cleanup());
    }
  }, 60_000);

  it('gives a page the remote restores from the back/forward cache, and its frames, the clock calls made while it was away', async () => {
    const { worker } = await startWorker({ app: { url: app.url }, connect: { cdpEndpoint: () => chrome.endpoint } });
    try {
      const { handle, close } = await openHandle(worker);
      const browser = driverOf(handle, [], { action: 30_000, test: 30_000 });
      const paused = Date.parse('2040-06-01T00:00:00Z');
      await browser.shown.navigate('/form');
      await browser.shown.navigate('/login');
      await browser.clock.install({ time: paused - 3_600_000 });
      await browser.clock.pauseAt(paused);
      await browser.shown.back();
      expect(await browser.shown.evaluate('[location.pathname, Date.now()]')).toEqual(['/form', paused]);
      await browser.shown.forward();
      await browser.addInitScript(() => {
        addEventListener('message', (event) => {
          if (event.data === 'now') (event.source as Window).postMessage(Date.now(), '*');
        });
      });
      await browser.shown.navigate('/');
      await browser.shown.evaluate(() => Promise.all(['/form', `${location.origin.replace('127.0.0.1', 'localhost')}/form`].map((src) => new Promise((resolve) => {
        const frame = document.createElement('iframe');
        frame.src = src;
        frame.addEventListener('load', resolve, { once: true });
        document.body.append(frame);
      }))).then(() => {
        Reflect.set(window, 'ticks', 0);
        setInterval(() => Reflect.set(window, 'ticks', (Reflect.get(window, 'ticks') as number) + 1), 1000);
        const errors: string[] = [];
        Reflect.set(window, 'errors', errors);
        addEventListener('error', (event) => errors.push(event.message));
        setTimeout(() => { throw new Error('boom'); }, 7_000);
        return null;
      }));
      const crossOriginNow = () => browser.shown.evaluate(() => new Promise<number>((resolve) => {
        addEventListener('message', (event) => resolve(event.data as number), { once: true });
        frames[1]?.postMessage('now', '*');
      }));
      await browser.shown.navigate('/login');
      await browser.clock.runFor(5_000);
      await browser.clock.runFor(5_000);
      await browser.shown.back();
      expect(await browser.shown.evaluate('[location.pathname, Date.now(), frames[0].Date.now(), window.ticks, window.errors]')).toEqual(['/', paused + 10_000, paused + 10_000, 10, ['Uncaught Error: boom']]);
      expect(await crossOriginNow()).toBe(paused + 10_000);
      await browser.clock.runFor(1_000);
      await browser.shown.forward();
      await browser.shown.back();
      expect(await browser.shown.evaluate('[location.pathname, Date.now(), window.ticks]')).toEqual(['/', paused + 11_000, 11]);
      await close();
    } finally {
      await worker.dispose(cleanup());
    }
  }, 60_000);

  it('sizes the remote tab\'s window to the viewport, at launch and on each setViewport', async () => {
    const { worker } = await startWorker(web({ connect: { cdpEndpoint: () => chrome.endpoint }, app: { url: app.url } }));
    try {
      const { handle, close } = await openHandle(worker);
      const browser = driverOf(handle, [], { action: 30_000, test: 30_000 });
      await browser.shown.navigate('/');
      const sizes = 'JSON.stringify([innerWidth, innerHeight, outerWidth, outerHeight])';
      expect(await browser.shown.evaluate(sizes)).toBe('[1280,720,1280,720]');
      await browser.shown.evaluate('addEventListener(\'resize\', () => { window.seenOnResize = `${innerWidth}/${outerWidth}`; })');
      await browser.setViewport({ width: 1000, height: 700 });
      expect(await browser.shown.evaluate(sizes)).toBe('[1000,700,1000,700]');
      await expect.poll(() => browser.shown.evaluate('window.seenOnResize'), { timeout: 5_000 }).toBe('1000/1000');
      await close();
    } finally {
      await worker.dispose(cleanup());
    }
  }, 60_000);

  it('scrolls with a timed touch swipe when the clock of the remote is behind', async () => {
    const { worker } = await startWorker({ app: { url: app.url }, connect: { cdpEndpoint: () => chrome.endpoint }, touchscreen: true });
    const now = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 3_600_000);
    try {
      const { handle, close } = await openHandle(worker);
      const browser = driverOf(handle, [], { action: 30_000, test: 30_000 });
      await browser.shown.navigate('/');
      await browser.shown.evaluate("document.body.style.height = '5000px'");
      const { root } = await handle.observe({}, operation());
      await handle.perform(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 100 }, operation());
      await expect.poll(() => browser.shown.evaluate<number>('window.scrollY'), { timeout: 5_000 }).toBeGreaterThanOrEqual(300);
      await close();
    } finally {
      clock.mockRestore();
      await worker.dispose(cleanup());
    }
  }, 60_000);

  it('reacquires a dropped remote at the next context by resolving the endpoint again', async () => {
    let current = chrome;
    let resolved = 0;
    const engine = web({
      app: { url: app.url },
      connect: {
        cdpEndpoint: () => {
          resolved += 1;
          return current.endpoint;
        },
      },
    });
    const { worker } = await startWorker(engine);
    try {
      const first = await openHandle(worker);
      await first.handle.navigate({ url: `${app.url}/` }, operation());
      const browser = driverOf(first.handle, [], { action: 10_000, test: 10_000 });
      const settled = (wait: Promise<unknown>) => wait.then(() => 'resolved', (cause: unknown) => (cause as { code?: unknown }).code);
      const waits = [settled(browser.waitForRequest('**/never')), settled(browser.waitForResponse('**/never'))];
      expect(resolved).toBe(1);

      await closeRemoteChrome(chrome);
      expect(existsSync(chrome.userDataDir)).toBe(false);
      expect(await Promise.all(waits)).toEqual(['ENGINE_FAILURE', 'ENGINE_FAILURE']);
      await first.close();
      const replacement = await launchRemoteChrome();
      current = replacement;
      chrome = replacement;

      const second = await openHandle(worker);
      expect(resolved).toBe(2);
      await second.handle.navigate({ url: `${app.url}/` }, operation());
      const headings = await second.handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } },
        operation(),
      );
      expect(headings[0]?.name).toBe('Home');
      await second.close();
    } finally {
      await worker.dispose(cleanup());
    }
  }, 90_000);

  it('never caches a browser that connects after the start was cancelled', async () => {
    let resolved = 0;
    const controller = new AbortController();
    const engine = web({
      app: { url: app.url },
      connect: {
        cdpEndpoint: () => {
          resolved += 1;
          queueMicrotask(() => controller.abort());
          return chrome.endpoint;
        },
      },
    });
    await expect(startWorker(engine, { signal: controller.signal })).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    expect(resolved).toBe(1);

    const { worker } = await startWorker(engine);
    try {
      expect(resolved).toBe(2);
    } finally {
      await worker.dispose(cleanup());
    }
    expect(chrome.proc.exitCode).toBeNull();
  }, 60_000);
});
