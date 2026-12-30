import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestError } from '@e2e-dev/core/engine';
import type { RequestTracker } from '../../src/request-tracker.ts';
import {
  call,
  chromiumOf,
  drive,
  openHandle,
  startWorker,
  testStep,
  type AnySurface,
  type AnyWorker,
  type Driver,
  type OpenedHandle,
  type RecordedStep,
} from '../helpers/harness.ts';

function buildLargeGzipJson(): { readonly decoded: string; readonly compressed: Buffer } {
  let state = 0x12345678;
  const raw = Buffer.alloc(120 * 1024);
  for (let i = 0; i < raw.length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    raw[i] = state & 0xff;
  }
  const decoded = JSON.stringify({ blob: raw.toString('base64') });
  return { decoded, compressed: gzipSync(Buffer.from(decoded)) };
}

const LARGE_GZIP_JSON = buildLargeGzipJson();

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function releaseHeld(): void {
  for (const response of held.splice(0)) {
    if (!response.headersSent) response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ released: true }));
  }
}

const PWA_PAGE = `<!doctype html><title>PWA</title><h1>PWA</h1><script>
  window.controlled = navigator.serviceWorker.register('/sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => navigator.serviceWorker.controller ?? new Promise((resolve) => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
    }))
    .then(() => true);
</script>`;

const PASSTHROUGH_WORKER = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (event) => {
  event.respondWith(fetch(event.request).then((reply) => {
    const headers = new Headers(reply.headers);
    headers.set('x-via', 'worker');
    return new Response(reply.body, { status: reply.status, headers });
  }));
});
`;

const held: ServerResponse[] = [];

function startTestServer(hits: Map<string, number>): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    hits.set(pathname, (hits.get(pathname) ?? 0) + 1);
    if (pathname === '/api/held') {
      held.push(response);
      return;
    }
    if (pathname === '/api/started') {
      response.writeHead(200, { 'content-type': 'text/plain', 'x-started': '1' });
      response.write('ab');
      held.push(response);
      return;
    }
    if (pathname === '/api/orders') {
      let raw = '';
      request.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
      request.on('end', () => {
        const status = request.method === 'POST' ? 201 : 200;
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ method: request.method, seq: url.searchParams.get('seq'), received: raw }));
      });
      return;
    }
    if (pathname === '/api/empty') {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '0' });
      response.end();
      return;
    }
    if (pathname === '/api/prefetched') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=60', 'content-length': '11' });
      response.end('{"sku":"B"}');
      return;
    }
    if (pathname === '/api/no-content') {
      response.writeHead(204);
      response.end();
      return;
    }
    if (pathname === '/api/redirect') {
      response.writeHead(302, { location: '/api/orders', 'content-type': 'text/plain' });
      response.end('moved');
      return;
    }
    if (pathname === '/api/cut') {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      response.write('{"partial":', () => {
        setTimeout(() => response.socket?.destroy(), 40);
      });
      return;
    }
    if (pathname === '/api/inline-named-attachment') {
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-disposition': 'inline; filename="attachment.txt"',
      });
      response.end('inline-body');
      return;
    }
    if (pathname === '/api/gzip-large') {
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(LARGE_GZIP_JSON.compressed.byteLength),
      });
      response.end(LARGE_GZIP_JSON.compressed);
      return;
    }
    if (pathname === '/api/half-meg') {
      const buf = Buffer.alloc(512 * 1024, 0x78);
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(buf.byteLength),
      });
      response.end(buf);
      return;
    }
    if (pathname === '/api/echo') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(`network:${hits.get(pathname)}`);
      return;
    }
    if (pathname === '/logo.png') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(Buffer.from([137, 80, 78, 71]));
      return;
    }
    if (pathname === '/api/missing') {
      response.writeHead(404);
      response.end();
      return;
    }
    if (pathname === '/pwa') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(PWA_PAGE);
      return;
    }
    if (pathname === '/sw.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end(PASSTHROUGH_WORKER);
      return;
    }
    if (pathname === '/frame') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<!doctype html><script>window.done = fetch('${url.searchParams.get('api')}?seq=frame', { mode: 'no-cors' })</script>`);
      return;
    }
    if (pathname === '/csp') {
      response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "img-src 'self'" });
      response.end('<!doctype html><title>CSP</title><img src="http://localhost:9/pixel.png">');
      return;
    }
    if (pathname === '/other') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>Other</title><h1>Other</h1>');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>Home</title><h1>Home</h1>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

describe('context.trackRequests and route times', () => {
  let server: Server;
  let origin: string;
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let surface: AnySurface;
  let browser: Driver;
  const steps: RecordedStep[] = [];
  const hits = new Map<string, number>();

  const reportedFailure = async (): Promise<unknown> => {
    await surface.flush(call());
    expect(opened.errors).toHaveLength(1);
    return opened.errors.shift();
  };

  beforeAll(async () => {
    const started = await startTestServer(hits);
    server = started.server;
    origin = started.url;
    ({ worker } = await startWorker({ app: { url: `${origin}/` } }));
  });

  afterAll(async () => {
    releaseHeld();
    await worker.dispose({ signal: AbortSignal.timeout(5_000) });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    hits.clear();
    steps.length = 0;
    opened = await openHandle(worker);
    surface = opened.handle;
    const step = testStep(steps, { action: 2_000, assertion: 2_000 });
    browser = drive(surface, step);
  });

  afterEach(async () => {
    releaseHeld();
    await opened.close();
  });

  it('waits after the action completes and exposes request/response metadata and bodies', async () => {
    await browser.shown.navigate('/');
    const orders = await browser.trackRequests({ method: 'POST', url: '**/api/orders*' });

    await browser.shown.evaluate(async () => {
      await fetch('/api/orders?seq=1', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-custom': 'yes' },
        body: JSON.stringify({ sku: 'A-1', qty: 2 }),
      });
      return null;
    });

    const entry = await orders.waitFor();
    expect(entry.method).toBe('POST');
    expect(entry.url).toBe(`${origin}/api/orders?seq=1`);
    expect(entry.headers['x-custom']).toBe('yes');
    expect(entry.postData).toBe('{"sku":"A-1","qty":2}');
    expect(entry.resourceType).toBe('fetch');
    expect(Date.parse(entry.startedAt)).not.toBeNaN();
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    expect(entry.state).toBe('responded');
    expect(entry.error).toBeUndefined();
    expect(entry.response?.status).toBe(201);
    expect(entry.response?.ok).toBe(true);
    await expect(entry.response!.json()).resolves.toEqual({
      method: 'POST',
      seq: '1',
      received: '{"sku":"A-1","qty":2}',
    });
  });

  it('advances a cursor across sequential and concurrent waitFor calls and resets on clear()', async () => {
    await browser.shown.navigate('/');
    const tracker = await browser.trackRequests('**/api/orders*');

    await browser.shown.evaluate(async () => {
      await fetch('/api/orders?seq=1');
      await fetch('/api/orders?seq=2');
      return null;
    });

    expect(tracker.count).toBe(2);
    expect(tracker.first()?.url).toBe(`${origin}/api/orders?seq=1`);
    expect(tracker.last()?.url).toBe(`${origin}/api/orders?seq=2`);
    expect(tracker.at(0)?.url).toBe(`${origin}/api/orders?seq=1`);
    expect(tracker.at(-1)?.url).toBe(`${origin}/api/orders?seq=2`);
    expect(tracker.at(5)).toBeUndefined();

    const snapshot = tracker.requests();
    expect(snapshot).toHaveLength(2);

    const first = await tracker.waitFor();
    const second = await tracker.waitFor();
    expect(first.url).toBe(`${origin}/api/orders?seq=1`);
    expect(second.url).toBe(`${origin}/api/orders?seq=2`);

    const waiting = Promise.all([tracker.waitFor(), tracker.waitFor()]);
    await browser.shown.evaluate(async () => {
      await fetch('/api/orders?seq=3');
      await fetch('/api/orders?seq=4');
      return null;
    });
    const [third, fourth] = await waiting;
    expect(third.url).toBe(`${origin}/api/orders?seq=3`);
    expect(fourth.url).toBe(`${origin}/api/orders?seq=4`);

    tracker.clear();
    expect(tracker.count).toBe(0);
    expect(tracker.requests()).toEqual([]);
    expect(tracker.first()).toBeUndefined();

    await browser.shown.evaluate(async () => {
      await fetch('/api/orders?seq=5');
      return null;
    });
    const fifth = await tracker.waitFor();
    expect(fifth.url).toBe(`${origin}/api/orders?seq=5`);
    expect(tracker.count).toBe(1);
  });

  it('supports RegExp, omitted pattern, sync filter predicates, and async waitFor predicates', async () => {
    await browser.shown.navigate('/');
    const all = await browser.trackRequests();
    const regex = await browser.trackRequests(/\/api\/orders\?seq=2$/);
    const filtered = await browser.trackRequests((req) => req.method === 'POST' && req.postData?.includes('target') === true);

    await browser.shown.evaluate(async () => {
      await fetch('/api/orders?seq=1', { method: 'POST', body: 'other' });
      await fetch('/api/orders?seq=2', { method: 'POST', body: 'target-payload' });
      return null;
    });

    await expect.poll(() => regex.count).toBe(1);
    await expect.poll(() => filtered.count).toBe(1);
    expect(all.count).toBeGreaterThanOrEqual(2);

    const matched = await all.waitFor(async (entry) => {
      if (!entry.url.includes('/api/orders')) return false;
      const body = await entry.response?.json<{ seq: string }>();
      return body?.seq === '2';
    });
    expect(matched.url).toBe(`${origin}/api/orders?seq=2`);

    const predicateSteps = steps.filter((s) => s.name === 'context.trackRequests' || s.name === 'context.trackRequests.waitFor');
    expect(predicateSteps.some((s) => s.label === 'predicate')).toBe(true);
    expect(predicateSteps.every((s) => !s.label.includes('target'))).toBe(true);

    const boom = new TestError('ASSERTION_FAILED', 'custom predicate error');
    await browser.shown.evaluate(async () => {
      await fetch('/api/orders?seq=3');
      return null;
    });
    await expect(
      all.waitFor(() => {
        throw boom;
      }),
    ).rejects.toBe(boom);
  });

  it('supports stage: "request" vs default stage: "settled"', async () => {
    await browser.shown.navigate('/');
    const sent = await browser.trackRequests('**/api/held');
    const settled = await browser.trackRequests('**/api/held');

    void browser.shown.evaluate(() => fetch('/api/held').then((r) => r.text())).catch(() => undefined);

    const pending = await sent.waitFor({ stage: 'request' });
    expect(pending.state).toBe('pending');
    expect(pending.response).toBeUndefined();
    expect(pending.durationMs).toBeUndefined();

    const waitingSettled = settled.waitFor();
    // oxlint-disable-next-line e2e/no-test-sleep -- a deliberate negative wait: the settled wait must stay pending while the server holds the response
    await new Promise((r) => setTimeout(r, 80));
    expect(settled.first()?.state).toBe('pending');
    releaseHeld();

    const done = await waitingSettled;
    expect(done.state).toBe('responded');
    expect(done.response?.status).toBe(200);
    await expect(done.response!.json()).resolves.toEqual({ released: true });
  });

  it('eagerly buffers bounded response bodies across navigation and handles empty, redirect, cut, and prefetched responses', async () => {
    await browser.shown.navigate('/');
    const orders = await browser.trackRequests('**/api/orders*');
    const specials = await browser.trackRequests('**/api/{empty,no-content,redirect,cut,prefetched}');

    await browser.shown.evaluate(async () => {
      await (await fetch('/api/orders?seq=nav', { method: 'POST', body: 'hello' })).text();
      await (await fetch('/api/empty')).text();
      await (await fetch('/api/no-content')).text();
      await (await fetch('/api/redirect')).text();
      await fetch('/api/cut').then((r) => r.text()).catch(() => undefined);
      const link = document.createElement('link');
      link.rel = 'prefetch';
      link.href = '/api/prefetched';
      document.head.append(link);
      return null;
    });

    const orderEntry = await orders.waitFor();
    await expect.poll(() => specials.requests().filter((r) => r.state !== 'pending').length).toBe(5);
    await browser.shown.navigate('/other');

    await expect(orderEntry.response!.json()).resolves.toEqual({
      method: 'POST',
      seq: 'nav',
      received: 'hello',
    });

    const empty = specials.requests().find((r) => r.url.endsWith('/api/empty'))!;
    const noContent = specials.requests().find((r) => r.url.endsWith('/api/no-content'))!;
    const redirect = specials.requests().find((r) => r.url.endsWith('/api/redirect'))!;
    const cut = specials.requests().find((r) => r.url.endsWith('/api/cut'))!;
    const prefetched = specials.requests().find((r) => r.url.endsWith('/api/prefetched'))!;

    await expect(empty.response!.text()).resolves.toBe('');
    await expect(noContent.response!.text()).resolves.toBe('');
    await expect(redirect.response!.text()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(cut.response!.text()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(prefetched.response!.json()).resolves.toEqual({ sku: 'B' });

    await browser.shown.navigate('/');
    const unbuffered = await browser.trackRequests('**/api/orders*', { captureBodies: false });
    await browser.shown.evaluate(async () => {
      await (await fetch('/api/orders?seq=live')).text();
      return null;
    });
    const liveEntry = await unbuffered.waitFor();
    await expect(liveEntry.response!.json()).resolves.toMatchObject({ seq: 'live' });
  });

  it('records cancelled requests, static assets, 404s, and route-fulfilled/aborted requests', async () => {
    await browser.shown.navigate('/');
    const cancelled = await browser.trackRequests('**/api/held');
    const missing = await browser.trackRequests('**/api/missing');
    const image = await browser.trackRequests('**/logo.png');
    const mocked = await browser.trackRequests('**/api/mocked');
    const mockedImage = await browser.trackRequests('**/mocked.png');
    const aborted = await browser.trackRequests('**/api/aborted');

    await browser.route('**/api/mocked', (route) => route.fulfill({ status: 202, json: { mocked: true } }));
    await browser.route('**/mocked.png', (route) => route.fulfill({ contentType: 'image/png', body: 'mocked-image' }));
    await browser.route('**/api/aborted', (route) => route.abort());

    await browser.shown.evaluate(async () => {
      const load = (src: string) => new Promise<void>((resolve) => {
        const img = document.createElement('img');
        img.addEventListener('load', () => resolve(), { once: true });
        img.addEventListener('error', () => resolve(), { once: true });
        img.src = src;
        document.body.append(img);
      });
      await load('/logo.png');
      await load('/mocked.png');
      await (await fetch('/api/missing')).text();
      await (await fetch('/api/mocked')).text();
      await fetch('/api/aborted').catch(() => undefined);
      const controller = new AbortController();
      const pending = fetch('/api/held', { signal: controller.signal }).catch(() => undefined);
      setTimeout(() => controller.abort(), 40);
      await pending;
      return null;
    });

    const cancelledEntry = await cancelled.waitFor();
    expect(cancelledEntry.state).toBe('failed');
    expect(cancelledEntry.error).toBeDefined();
    expect(cancelledEntry.durationMs).toBeGreaterThan(0);

    const missingEntry = await missing.waitFor();
    expect(missingEntry.state).toBe('responded');
    expect(missingEntry.response?.status).toBe(404);

    const imgEntry = await image.waitFor();
    expect(imgEntry.state).toBe('responded');
    expect(imgEntry.resourceType).toBe('image');
    expect(imgEntry.response?.status).toBe(200);

    const mockEntry = await mocked.waitFor();
    expect(mockEntry.state).toBe('responded');
    expect(mockEntry.response?.status).toBe(202);
    await expect(mockEntry.response!.json()).resolves.toEqual({ mocked: true });

    const mockedImageEntry = await mockedImage.waitFor();
    await expect(mockedImageEntry.response!.text()).resolves.toBe('mocked-image');
    expect(hits.get('/mocked.png')).toBeUndefined();

    const abortEntry = await aborted.waitFor();
    expect(abortEntry.state).toBe('failed');
    expect(abortEntry.error).toBeDefined();
  });

  it('reports a request the Content Security Policy blocked as failed with error "csp"', async () => {
    const pixels = await browser.trackRequests('**/pixel.png');
    await browser.shown.navigate('/csp');
    const entry = await pixels.waitFor();
    expect(entry).toMatchObject({ state: 'failed', error: 'csp' });
  });

  it('fails a request whose tab closes before its response, so a stopped tracker still settles it', async () => {
    await browser.shown.navigate('/');
    const tracker = await browser.trackRequests('**/api/held');
    const tab = await surface.screens.open!(call());
    await surface.screens.focus({ id: tab.id }, call());
    await browser.shown.navigate('/');
    await browser.shown.evaluate(() => {
      void fetch('/api/held').catch(() => undefined);
      return null;
    });
    await expect.poll(() => tracker.requests().map((entry) => entry.state)).toEqual(['pending']);

    await tracker.stop();
    await surface.screens.close({ id: tab.id }, call());
    const entry = await tracker.waitFor();
    expect(entry).toMatchObject({ state: 'failed', error: expect.any(String) });
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('fails pending page and child-frame requests that a navigation cancels, and settles a beacon that outlives it', async () => {
    await browser.shown.navigate('/');
    const tracker = await browser.trackRequests('**/api/held');
    await browser.shown.evaluate(async () => {
      void fetch('/api/held').catch(() => undefined);
      const frame = document.createElement('iframe');
      frame.src = '/other';
      const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
      document.body.append(frame);
      await loaded;
      void frame.contentWindow?.fetch('/api/held').catch(() => undefined);
      navigator.sendBeacon('/api/held', 'x');
      frame.contentWindow?.navigator.sendBeacon('/api/held', 'x');
      return null;
    });
    await expect.poll(() => tracker.requests().map((entry) => entry.state)).toEqual(['pending', 'pending', 'pending', 'pending']);
    await expect.poll(() => held.filter(({ req }) => req.method === 'POST').length).toBe(2);

    await browser.shown.navigate('/other');
    releaseHeld();
    await expect.poll(() => tracker.requests().map(({ state, error, response }) => ({ state, error, status: response?.status }))).toEqual([
      { state: 'failed', error: 'net::ERR_ABORTED', status: undefined },
      { state: 'failed', error: 'net::ERR_ABORTED', status: undefined },
      { state: 'responded', error: undefined, status: 200 },
      { state: 'failed', error: 'net::ERR_ABORTED', status: undefined },
    ]);
  });

  it('settles a beacon whose response started before a navigation', async () => {
    await browser.shown.navigate('/');
    const tracker = await browser.trackRequests('**/api/started');
    const started = chromiumOf(surface).target(undefined).page.session.once('Network.responseReceivedExtraInfo', ({ headers }) => headers['x-started'] === '1');
    await browser.shown.evaluate(() => navigator.sendBeacon('/api/started', 'x'));
    await started;

    await browser.shown.navigate('/other');
    await expect.poll(() => tracker.requests().map(({ state, response }) => ({ state, status: response?.status }))).toEqual([
      { state: 'responded', status: 200 },
    ]);
  });

  it('records requests from a cross-origin frame and a dedicated worker', async () => {
    await browser.shown.navigate('/');
    const tracker = await browser.trackRequests('**/api/orders*');
    const frameOrigin = origin.replace('127.0.0.1', 'localhost');
    await browser.shown.evaluate(async ([frameUrl, api]) => {
      const frame = document.createElement('iframe');
      frame.src = `${frameUrl}/frame?api=${encodeURIComponent(api!)}`;
      document.body.append(frame);
      const source = `fetch(${JSON.stringify(`${api}?seq=worker`)}).then(() => postMessage('done'))`;
      const dedicated = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
      await new Promise((resolve) => dedicated.addEventListener('message', resolve, { once: true }));
      return null;
    }, [frameOrigin, `${origin}/api/orders`] as const);
    await expect.poll(() => tracker.requests().map((entry) => entry.url).toSorted(), { timeout: 5_000 })
      .toEqual([`${origin}/api/orders?seq=frame`, `${origin}/api/orders?seq=worker`]);
  });

  it('ignores service worker internal fetches', async () => {
    await browser.shown.navigate('/pwa');
    await browser.shown.evaluate(async () => {
      await (window as unknown as { controlled: Promise<boolean> }).controlled;
      return null;
    });
    const tracker = await browser.trackRequests('**/api/orders*');

    await browser.shown.evaluate(async () => {
      await fetch('/api/orders?seq=sw');
      return null;
    });

    const entry = await tracker.waitFor();
    expect(entry.response?.headers['x-via']).toBe('worker');
    expect(tracker.count).toBe(1);
  });

  it('counts calls for expect.poll and keeps request secrets out of wait diagnostics', async () => {
    await browser.shown.navigate('/');
    const analytics = await browser.trackRequests('**/api/analytics');
    const orders = await browser.trackRequests('**/api/orders*');

    await browser.shown.evaluate(async () => {
      await fetch('/api/orders?seq=a', {
        method: 'POST',
        headers: { authorization: 'Bearer super-secret-token' },
        body: JSON.stringify({ secretField: 'never-print-body' }),
      });
      await fetch('/api/orders?seq=b');
      return null;
    });
    await expect.poll(() => orders.count, { timeout: 2_000 }).toBe(2);
    expect(analytics.count).toBe(0);

    await orders.waitFor();
    await orders.waitFor();
    const failure = await orders.waitFor({ timeout: 200 }).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'ACTION_FAILED' });
    const message = (failure as Error).message;
    expect(message).toContain('/api/orders?…');
    expect(message).not.toContain('seq=a');
    expect(message).not.toContain('super-secret-token');
    expect(message).not.toContain('never-print-body');
  });

  it('works before first navigation, across restart/clearState, across tabs, and stops cleanly with stop() / await using', async () => {
    const docs = await browser.trackRequests('**/other');
    await browser.shown.navigate('/other');
    await expect.poll(() => docs.count).toBe(1);

    const orders = await browser.trackRequests('**/api/orders*');
    await surface.openApp({ restart: true }, call());
    await browser.shown.navigate('/');
    await browser.shown.evaluate(() => fetch('/api/orders?seq=after-restart').then((r) => r.text()));
    await expect.poll(() => orders.count).toBe(1);

    const resetRequest = browser.waitForRequest('**/api/orders*', { timeout: 10_000 });
    const resetResponse = browser.waitForResponse('**/api/orders*', { timeout: 10_000 });
    await surface.reset(call());
    await browser.shown.navigate('/');
    await browser.shown.evaluate(() => fetch('/api/orders?seq=after-reset').then((r) => r.text()));
    await expect.poll(() => orders.count).toBe(2);
    expect((await Promise.all([resetRequest, resetResponse])).map(({ url }) => url)).toEqual([`${origin}/api/orders?seq=after-reset`, `${origin}/api/orders?seq=after-reset`]);

    const secondTab = await surface.screens.open!(call());
    await surface.screens.focus({ id: secondTab.id }, call());
    await browser.shown.navigate('/');
    await browser.shown.evaluate(() => fetch('/api/orders?seq=tab2').then((r) => r.text()));
    await expect.poll(() => orders.count).toBe(3);
    await surface.screens.close({ id: secondTab.id }, call());

    await orders.stop();
    await orders.stop();
    await browser.shown.evaluate(() => fetch('/api/orders?seq=after-stop').then((r) => r.text()));
    expect(orders.count).toBe(3);

    expect((await orders.waitFor()).url).toContain('after-restart');
    expect((await orders.waitFor()).url).toContain('after-reset');
    expect((await orders.waitFor()).url).toContain('tab2');
    const stopWaitStart = Date.now();
    await expect(orders.waitFor({ timeout: 1_500 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(Date.now() - stopWaitStart).toBeLessThan(500);

    let scopedRef: RequestTracker | undefined;
    {
      await using scoped = await browser.trackRequests('**/api/orders*');
      scopedRef = scoped;
      await browser.shown.evaluate(() => fetch('/api/orders?seq=in-scope').then((r) => r.text()));
      await expect.poll(() => scoped.count).toBe(1);
    }
    await browser.shown.evaluate(() => fetch('/api/orders?seq=after-using').then((r) => r.text()));
    expect(scopedRef?.count).toBe(1);
  });

  it('latches an async filter predicate as INVALID_ARGUMENT', async () => {
    await browser.shown.navigate('/');

    // @ts-expect-error Async filter predicate is rejected at runtime with INVALID_ARGUMENT.
    await browser.trackRequests(async () => false);
    await browser.shown.evaluate(() => fetch('/api/orders?seq=async-pred').then((r) => r.text()));
    expect(await reportedFailure()).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('supports context.route(..., { times }) to handle only the first N matching requests', async () => {
    await browser.shown.navigate('/');
    await expect(
      browser.route('**/api/echo', (r) => r.fulfill({ body: 'x' }), { times: 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      browser.route('**/api/echo', (r) => r.fulfill({ body: 'x' }), { times: 1.5 }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await browser.route('**/api/echo', (route) => route.fulfill({ body: 'mocked' }), { times: 2 });

    const replies = await browser.shown.evaluate(async () => [
      await (await fetch('/api/echo')).text(),
      await (await fetch('/api/echo')).text(),
      await (await fetch('/api/echo')).text(),
    ]);
    expect(replies).toEqual(['mocked', 'mocked', 'network:1']);
    expect(hits.get('/api/echo')).toBe(1);
  });

  it('shows the url, body, and cookie a routed request sent in waitForRequest and the tracked request', async () => {
    await browser.shown.navigate('/');
    await browser.shown.evaluate(() => { document.cookie = 'lang=en; path=/'; return null; });
    const tracker = await browser.trackRequests('**/api/orders*');
    await browser.route('**/api/orders*', (route) => route.continue({ url: '/api/orders?seq=rewritten', postData: 'final' }));
    const [request, response] = await Promise.all([
      browser.waitForRequest('**/api/orders*'),
      browser.waitForResponse('**/api/orders*'),
      browser.shown.evaluate(() => fetch('/api/orders?seq=continued', { method: 'POST', body: 'draft' }).then(() => null)),
    ]);
    const tracked = await tracker.waitFor();
    const sent = `${origin}/api/orders?seq=rewritten`;
    expect([request.url, response.url, tracked.url, tracked.response?.url]).toEqual([sent, sent, sent, sent]);
    expect([request.postData, response.request.postData, tracked.postData]).toEqual(['final', 'final', 'final']);
    expect([request.headers['cookie'], tracked.headers['cookie']]).toEqual(['lang=en', 'lang=en']);
    await expect(response.json()).resolves.toMatchObject({ seq: 'rewritten', received: 'final' });
  });

  it('preserves latched handler errors when a { times: 1 } route throws or fails to decide', async () => {
    await browser.shown.navigate('/');
    await browser.route(
      '**/api/echo',
      () => {
        throw new Error('one-shot boom');
      },
      { times: 1 },
    );
    await browser.shown.evaluate(() => fetch('/api/echo').then((r) => r.text()).catch(() => 'failed'));
    expect(await reportedFailure()).toMatchObject({ message: 'one-shot boom' });

    await expect(browser.shown.evaluate(() => fetch('/api/echo').then((r) => r.text()))).resolves.toBe('network:1');

    let callNum = 0;
    const secondHandled = deferred();
    await browser.route(
      '**/api/echo*',
      async (route) => {
        callNum += 1;
        const current = callNum;
        if (current === 1) await secondHandled.promise;
        else secondHandled.resolve();
        await route.fulfill({ body: `mocked:${current}` });
      },
      { times: 2 },
    );
    const concurrent = await browser.shown.evaluate(async () =>
      Promise.all([
        fetch('/api/echo?first=1').then((r) => r.text()),
        fetch('/api/echo?second=2').then((r) => r.text()),
      ]),
    );
    expect(concurrent).toEqual(['mocked:1', 'mocked:2']);
    await expect(browser.shown.evaluate(() => fetch('/api/echo?third=3').then((r) => r.text()))).resolves.toBe('network:2');
    await surface.flush(call());
    expect(opened.errors).toHaveLength(0);
  });

  it('does not let a timed-out predicate consume entries, invalidates pre-clear predicates, lets pending entries settle after stop(), and labels throwing filter predicates', async () => {
    await browser.shown.navigate('/');
    const tracker = await browser.trackRequests('**/api/orders*');
    await browser.shown.evaluate(async () => {
      await (await fetch('/api/orders?seq=late')).text();
      return null;
    });

    const latePredicate = deferred();
    const latePredicateDone = deferred();
    await expect(
      tracker.waitFor(
        async () => {
          await latePredicate.promise;
          latePredicateDone.resolve();
          return true;
        },
        { timeout: 100 },
      ),
    ).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    latePredicate.resolve();
    await latePredicateDone.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect((await tracker.waitFor({ timeout: 500 })).url).toContain('seq=late');

    tracker.clear();
    await browser.shown.evaluate(async () => {
      await (await fetch('/api/orders?seq=before-clear')).text();
      return null;
    });
    const firstSeen = deferred();
    const firstReleased = deferred();
    const waitAfterClear = tracker.waitFor(async (entry) => {
      if (entry.url.includes('before-clear')) {
        firstSeen.resolve();
        await firstReleased.promise;
        return true;
      }
      return entry.url.includes('after-clear');
    });
    await firstSeen.promise;
    tracker.clear();
    await browser.shown.evaluate(async () => {
      await (await fetch('/api/orders?seq=after-clear')).text();
      return null;
    });
    firstReleased.resolve();
    expect((await waitAfterClear).url).toContain('seq=after-clear');

    const heldTracker = await browser.trackRequests('**/api/held*');
    const oldHeld = browser.shown.evaluate(() => fetch('/api/held?old=1').then((r) => r.text())).catch(() => undefined);
    await vi.waitFor(() => expect(heldTracker.count).toBe(1));
    heldTracker.clear();
    void browser.shown.evaluate(() => fetch('/api/held?new=1').then((r) => r.text())).catch(() => undefined);
    await vi.waitFor(() => expect(heldTracker.count).toBe(1));
    const waitSettled = heldTracker.waitFor({ timeout: 1_500 });
    await heldTracker.stop();
    const firstHeld = held.shift();
    firstHeld?.writeHead(200, { 'content-type': 'application/json' });
    firstHeld?.end(JSON.stringify({ released: 'old' }));
    await oldHeld;
    releaseHeld();
    const settledEntry = await waitSettled;
    expect(settledEntry.url).toContain('new=1');
    expect(settledEntry.state).toBe('responded');
    expect(settledEntry.response?.status).toBe(200);

    const hangingTracker = await browser.trackRequests('**/api/orders*');
    await browser.shown.evaluate(async () => {
      await (await fetch('/api/orders?seq=pre-clear-hang')).text();
      return null;
    });
    const hangStarted = deferred();
    const hangReleased = deferred();
    const hangWait = hangingTracker.waitFor(async () => {
      hangStarted.resolve();
      await hangReleased.promise;
      return false;
    }, { timeout: 1_500 });
    await hangStarted.promise;
    const hangStopStart = Date.now();
    hangingTracker.clear();
    await hangingTracker.stop();
    await expect(hangWait).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(Date.now() - hangStopStart).toBeLessThan(500);
    hangReleased.resolve();

    await browser.trackRequests(() => {
      throw new Error('filter boom');
    });
    await browser.shown.evaluate(async () => {
      await (await fetch('/api/orders?seq=throw-filter')).text();
      return null;
    });
    expect(await reportedFailure()).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('trackRequests predicate failed: filter boom'),
    });
  });

  it('captures inline filename=attachment and <512KiB gzip bodies across navigation, and enforces the 16MiB concurrent body budget', async () => {
    await browser.shown.navigate('/');
    const inlineTracker = await browser.trackRequests('**/api/inline-named-attachment');
    const gzipTracker = await browser.trackRequests('**/api/gzip-large');
    await browser.shown.evaluate(async () => {
      await (await fetch('/api/inline-named-attachment')).text();
      await (await fetch('/api/gzip-large')).text();
      return null;
    });
    const inlineEntry = await inlineTracker.waitFor();
    const gzipEntry = await gzipTracker.waitFor();
    // oxlint-disable-next-line e2e/no-test-sleep -- eager body captures have no completion signal; this lets them finish before the navigation they must survive
    await new Promise((r) => setTimeout(r, 100));
    await browser.shown.navigate('/other');

    expect(LARGE_GZIP_JSON.compressed.byteLength).toBeGreaterThan(64 * 1024);
    expect(Buffer.byteLength(LARGE_GZIP_JSON.decoded)).toBeLessThan(512 * 1024);
    await expect(inlineEntry.response!.text()).resolves.toBe('inline-body');
    const decoded = await gzipEntry.response!.json<{ blob: string }>();
    expect(decoded.blob).toBe(JSON.parse(LARGE_GZIP_JSON.decoded).blob);

    const burstTab = await surface.screens.open!(call());
    await surface.screens.focus({ id: burstTab.id }, call());
    await browser.shown.navigate('/');
    const burst = await browser.trackRequests('**/api/half-meg*');
    await browser.shown.evaluate(async () => {
      await Promise.all(
        Array.from({ length: 40 }, (_, i) => fetch(`/api/half-meg?i=${i}`).then((r) => r.arrayBuffer())),
      );
      return null;
    });
    await expect.poll(() => burst.count).toBe(40);
    // oxlint-disable-next-line e2e/no-test-sleep -- eager body captures have no completion signal; this lets the burst fill the body budget before the tab closes
    await new Promise((r) => setTimeout(r, 150));
    await surface.screens.close({ id: burstTab.id }, call());

    const results = await Promise.allSettled(burst.requests().map((entry) => entry.response!.body()));
    const survived = results.filter((r) => r.status === 'fulfilled').length;
    expect(survived).toBeGreaterThan(0);
    expect(survived).toBeLessThanOrEqual(32);
  });

  it('rejects a waitFor with an in-flight async predicate immediately when the handle is disposed', async () => {
    await browser.shown.navigate('/');
    const tracker = await browser.trackRequests('**/api/orders*');
    await browser.shown.evaluate(() => fetch('/api/orders?seq=dispose-pred').then((r) => r.text()));
    await expect.poll(() => tracker.count).toBe(1);

    let entered!: () => void;
    let release!: () => void;
    const predicateEntered = new Promise<void>((resolve) => { entered = resolve; });
    const predicateGate = new Promise<void>((resolve) => { release = resolve; });

    const waiting = tracker.waitFor(async () => {
      entered();
      await predicateGate;
      return true;
    }, { timeout: 2_000 });

    await predicateEntered;
    const rejection = expect(waiting).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('browser context was closed'),
    });
    const startedAt = Date.now();
    await surface.dispose(call());
    await rejection;
    expect(Date.now() - startedAt).toBeLessThan(500);

    release();
    await Promise.resolve();
  });
});
