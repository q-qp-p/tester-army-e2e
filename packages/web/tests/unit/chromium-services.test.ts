import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { EngineError, TestError, withTimeout, type EngineCall, type EngineEvent } from '@e2e-dev/core/engine';
import { CLOSED_SHADOW_ROOTS_KEY, REGISTRY_KEY } from '@e2e-dev/dom';
import type { Connection, Session } from '@e2e-dev/dom/cdp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CdpPageLogTracker, installCdpAppLog } from '../../src/chromium/app-log.ts';
import { clearCookies, getCookies, setCookies } from '../../src/chromium/cookies.ts';
import { CdpDownloadManager, downloadCancelSignal } from '../../src/chromium/downloads.ts';
import { isNavigationRaceError } from '../../src/chromium/errors.ts';
import { Ffmpeg } from '../../src/chromium/ffmpeg.ts';
import * as launch from '../../src/chromium/launch.ts';
import { CdpNetworkManager } from '../../src/chromium/network.ts';
import { CdpNetworkTrace } from '../../src/chromium/network-trace.ts';
import { WORLD_NAME } from '../../src/chromium/page.ts';
import { attachPersistentChromium } from '../../src/chromium/recovery.ts';
import { exportStorageState, importStorageState } from '../../src/chromium/storage.ts';
import { TargetRouter } from '../../src/chromium/targets.ts';
import { VideoRecorder } from '../../src/chromium/video.ts';
import { web, type WebOptions } from '../../src/index.ts';
import * as install from '../../src/install.ts';
import { selectorNode } from '../helpers/locators.ts';
import { parseStorageState, serializeStorageState } from '../../src/storage-state.ts';
import { BackgroundHandlers } from '../../src/support.ts';
import { chromiumOf, driverOf, fakeChromium, openHandle, startWorker, testPage } from '../helpers/harness.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { blobBytes, decodePng } from '../helpers/png.ts';

async function listen() {
  const hits: string[] = [];
  const auth: (string | undefined)[] = [];
  const preflights: { url: string; method?: string; headers?: string }[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/cors-dynamic') {
      const origin = req.headers.origin;
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      }
      if (req.method === 'OPTIONS') {
        const requested = req.headers['access-control-request-headers'];
        const method = req.headers['access-control-request-method'];
        preflights.push({ url: req.url, ...(method === undefined ? {} : { method }), ...(requested === undefined ? {} : { headers: requested }) });
        res.setHeader('Access-Control-Allow-Methods', method ?? 'GET, POST');
        if (requested) res.setHeader('Access-Control-Allow-Headers', requested);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ headers: req.headers, method: req.method }));
      return;
    }
    if (req.url === '/bearer' || req.url === '/unchallenged') {
      auth.push(req.headers.authorization);
      if (req.url === '/bearer') res.setHeader('WWW-Authenticate', 'Bearer realm="basic"');
      res.writeHead(401);
      res.end('denied');
      return;
    }
    if (req.url === '/auth' || req.url === '/refuse') {
      if (req.url === '/auth') auth.push(req.headers.authorization);
      if (req.url === '/refuse' || req.headers.authorization !== 'Basic YTpi') {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="local"' });
        res.end('denied');
        return;
      }
    }
    if (req.url === '/bytes') {
      req.pipe(res);
    } else if (req.url === '/compressed') {
      const body = gzipSync('żółw');
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': body.length });
      res.end(body);
    } else if (req.url === '/corrupt') {
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Set-Cookie': 'session=renewed; Path=/' });
      res.end('{"ok":true}');
    } else if (req.url === '/encoded') {
      res.writeHead(200, { 'Content-Encoding': 'custom' });
      res.write('opaque');
      res.end();
    } else if (req.url === '/dedicated.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`onmessage = () => fetch('/offline').then(() => postMessage('online'), () => postMessage('offline'));
        Promise.all([fetch('/worker-data').then(r => r.text()), fetch('/echo').then(r => r.json())])
          .then(([body, echo]) => postMessage([body, echo.headers['x-gate']]))`);
    } else if (req.url === '/shared.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end("onconnect = (event) => event.ports[0].postMessage('synced')");
    } else if (req.url === '/worker.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end("console.log('worker started')");
    } else if (req.url === '/versioned.js') {
      const version = hits.filter((hit) => hit === req.url).length;
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`addEventListener('message', (event) => { if (event.data === 'skip') skipWaiting(); });
        addEventListener('fetch', (event) => { if (event.request.url.endsWith('/version')) event.respondWith(new Response('v${version}')); });`);
    } else if (req.url === '/identity.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`addEventListener('message', async (event) => {
        const { headers } = await fetch('/echo').then((response) => response.json());
        event.source.postMessage([navigator.language, headers['user-agent'], headers['accept-language'], Intl.DateTimeFormat().resolvedOptions().timeZone]);
      });`);
    } else if (req.url === '/cross') {
      const dest = req.headers.host === new URL(app.origin).host ? other : app;
      res.writeHead(302, { Location: dest.origin + '/echo' });
      res.end();
    } else if (req.url === '/cross-cors') {
      res.writeHead(302, { Location: other.origin + '/cors-dynamic' });
      res.end();
    } else if (req.url === '/pending') {
      res.writeHead(200, { 'Content-Disposition': 'attachment; filename="pending.txt"' });
      res.write(Buffer.alloc(16_384));
    } else if (req.url === '/download') {
      res.writeHead(200, { 'Content-Disposition': 'attachment; filename="my file.txt"' });
      res.end('contents');
    } else if (req.url === '/endless') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('waiting for cancellation');
    } else if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('start');
      setTimeout(() => res.end('end'), 150);
    } else if (req.url === '/cut') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '999' });
      res.write('start');
      setTimeout(() => res.destroy(), 50);
    } else if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/echo' });
      res.end();
    } else if (req.url === '/bad' || req.url === '/favicon.ico') {
      res.writeHead(404);
      res.end();
    } else if (req.url === '/isolated') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' });
      res.end('<html><body>isolated</body></html>');
    } else if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>test</body></html>');
    } else {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ headers: req.headers, method: req.method, body }));
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits, auth, preflights, server };
}

let chrome: RemoteChrome;
let app: Awaited<ReturnType<typeof listen>>;
let other: typeof app;
let connection: Connection;
let root: Session;
let dir: string;
let contextId: string;
let targetId: string;
let session: Session;
const contexts: string[] = [];
const resolveUrl = (url: string) => new URL(url, app.origin).href;
const call = (timeoutMs = 5000): EngineCall => ({ timeoutMs, origin: 'test', signal: new AbortController().signal });

async function context() {
  const { browserContextId } = await root.send('Target.createBrowserContext');
  contexts.push(browserContextId);
  return browserContextId;
}

async function page(browserContextId?: string) {
  const created = await root.send('Target.createTarget', { url: 'about:blank', ...(browserContextId === undefined ? {} : { browserContextId }) });
  const { sessionId } = await root.send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
  const attached = connection.session(sessionId);
  await Promise.all([attached.send('Page.enable'), attached.send('Network.enable')]);
  return { targetId: created.targetId, session: attached };
}

async function navigate(tab: Session, url = app.origin) {
  await Promise.all([tab.once('Page.loadEventFired'), tab.send('Page.navigate', { url })]);
}

async function evaluate(expression: string, tab = session): Promise<unknown> {
  const { result, exceptionDetails } = await tab.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}

async function otherFrame(tab: Session) {
  const url = other.origin.replace('127.0.0.1', 'localhost');
  await evaluate(`new Promise(resolve => {
    const frame = document.createElement('iframe');
    frame.onload = () => resolve(true);
    frame.src = ${JSON.stringify(url)};
    document.body.append(frame);
  })`, tab);
  const { targetInfos } = await root.send('Target.getTargets');
  const frame = targetInfos.find((info) => info.type === 'iframe' && info.url === url + '/');
  if (frame === undefined) throw new Error('cross-site frame did not receive a target');
  const { sessionId } = await root.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true });
  const frameSession = connection.session(sessionId);
  await frameSession.send('Network.enable');
  return frameSession;
}

function network(protectedApp = false, headers: Record<string, string> = {}) {
  const errors: unknown[] = [];
  const manager = new CdpNetworkManager({
    handlers: new BackgroundHandlers((error) => errors.push(error)),
    resolveUrl, projectPath: (file) => path.join(dir, file), credentialScope: new Set([app.origin]),
    ...(protectedApp ? { headers: { 'X-Gate': 'open', ...headers }, basicAuth: { username: 'a', password: 'b' } } : {}),
    step: (_options, run) => (...args) => run(call(), ...args),
    onDisconnect: (handler) => connection.onClose(handler),
  });
  return { manager, errors };
}

beforeAll(async () => {
  chrome = await launchRemoteChrome(['--site-per-process']);
  connection = (await launch.connectChromium({ endpoint: chrome.endpoint }, call())).connection;
  root = connection.root;
  [app, other] = await Promise.all([listen(), listen()]);
});

beforeEach(async () => {
  app.auth.length = other.auth.length = 0;
  dir = await mkdtemp(path.join(tmpdir(), 'chromium-services-'));
  contextId = await context();
  ({ session, targetId } = await page(contextId));
});

afterEach(async () => {
  for (const browserContextId of contexts.splice(0)) await root.send('Target.disposeBrowserContext', { browserContextId });
  await rm(dir, { recursive: true, force: true });
});

afterAll(async () => {
  connection?.close();
  app?.server.close();
  other?.server.close();
  if (chrome) await closeRemoteChrome(chrome);
});

describe('direct Chromium services', () => {
  it('probes the headless build that failed to launch', async () => {
    const cause = new EngineError('ENGINE_FAILURE', 'Chromium exited before it answered', { retryable: false });
    using start = vi.spyOn(launch, 'launchChromium').mockRejectedValueOnce(cause);
    using probe = vi.spyOn(install, 'browserLibraryGaps').mockResolvedValueOnce({ missing: ['libnss3.so'], outdated: [] });
    await expect(startWorker()).rejects.toMatchObject({
      cause, code: 'ENGINE_FAILURE',
      message: expect.stringMatching(/libnss3\.so.*npx @e2e-dev\/web install chromium --with-deps.*\nlaunch error: Chromium exited/),
    });
    expect(start).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledWith('chromium', process.env, false, expect.anything());
  });

  it('closes the remaining tabs even when the first close fails', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      await testPage(surface);
      const first = surface.target(undefined).page;
      const second = await surface.openTab(call().signal);
      vi.spyOn(first, 'close').mockRejectedValueOnce(new Error('first close failed'));
      await expect(surface.closeApp(call())).rejects.toThrow('first close failed');
      await vi.waitFor(() => expect(second.page.isClosed()).toBe(true));
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('disposes the browser context even when a session never finishes detaching', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const opened = await openHandle(worker);
      const surface = chromiumOf(opened.handle);
      await testPage(surface);
      const tab = surface.target(undefined).page;
      vi.spyOn(surface.network(), 'detachSession').mockReturnValueOnce(new Promise(() => {}));
      await opened.close();
      await vi.waitFor(() => expect(tab.isClosed()).toBe(true));
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('waits on in-flight dispose without rethrowing prior cleanup failures on a second caller', async () => {
    const ownChrome = await launchRemoteChrome();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const release = vi.fn(async () => {
      await gate;
      throw new Error('lease release failed');
    });
    const engine = web({
      app: { url: app.origin },
      browser: {
        name: 'test-provider',
        scope: 'attempt',
        acquire: async () => ({ id: 'lease-1', cdpEndpoint: ownChrome.endpoint }),
        release,
      },
    });
    const prepared = await engine.provision!({
      runId: 'run-1',
      targetName: 'web',
      projectRoot: process.cwd(),
      headed: false,
      demand: 1,
      signal: new AbortController().signal,
      onEvent() {},
    });
    const resource = prepared.resources?.[0];
    const { worker } = await startWorker(engine, resource === undefined ? {} : { resource });
    try {
      const opened = await openHandle(worker);
      const surface = chromiumOf(opened.handle);
      const first = surface.dispose({ signal: AbortSignal.timeout(5_000) });
      const second = surface.dispose({ signal: AbortSignal.timeout(5_000) });
      let secondDone = false;
      void second.then(() => { secondDone = true; });
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      expect(secondDone).toBe(false);
      releaseGate();
      await expect(first).rejects.toThrow('lease release failed');
      await expect(second).resolves.toBeUndefined();
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
      await prepared.dispose?.({ signal: AbortSignal.timeout(10_000) });
      await closeRemoteChrome(ownChrome);
    }
  });

  it('retries screenshot capture with fresh masks when a child iframe navigates inside the capture window, without retrying invalid clips', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const opened = await openHandle(worker);
      const surface = chromiumOf(opened.handle);
      const tab = await testPage(surface);
      await tab.setContent('<style>body{margin:0;background:white}</style><iframe id="sub" style="display:block;width:300px;height:120px;border:0" srcdoc="<p>v1</p>"></iframe>');
      const cdpPage = surface.target(undefined).page;
      await vi.waitFor(() => expect(cdpPage.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2));
      const childBefore = cdpPage.frames().find((frame) => frame.frameId !== cdpPage.mainFrame)!;
      const beforeWorldId = childBefore.mainWorldId;
      const origSend = cdpPage.session.send.bind(cdpPage.session) as (method: string, params?: unknown) => Promise<unknown>;
      let captureCount = 0;
      using sendSpy = vi.spyOn(cdpPage.session, 'send').mockImplementation((async (method: string, params?: unknown) => {
        if (method === 'Page.captureScreenshot') {
          captureCount += 1;
          if (captureCount === 1) {
            await tab.evaluate(
              `document.getElementById('sub').srcdoc = '<body style="margin:0;background:white"><input type="password" value="topsecret" style="position:fixed;inset:0;width:100vw;height:100vh;border:0;margin:0;background:white"></body>'`,
            );
            await vi.waitFor(() => {
              const world = cdpPage.frame(childBefore.frameId)?.mainWorldId;
              if (world === undefined || world === beforeWorldId) throw new Error('the child frame has not entered a new main world');
            });
          }
        }
        return origSend(method, params);
      }) as typeof cdpPage.session.send);
      const image = await opened.handle.artifacts!.screenshot!({}, call());
      expect(captureCount).toBe(2);
      const png = decodePng(await blobBytes(image));
      const [r, g, b] = png.pixelAt(150, 60);
      expect([r, g, b]).toEqual([0, 0, 0]);
      sendSpy.mockRestore();

      let layoutMetricsCount = 0;
      const worldBeforeClip = cdpPage.frame(childBefore.frameId)?.mainWorldId;
      using clipSpy = vi.spyOn(cdpPage.session, 'send').mockImplementation((async (method: string, params?: unknown) => {
        if (method === 'Page.getLayoutMetrics') {
          layoutMetricsCount += 1;
          if (layoutMetricsCount === 1) {
            await tab.evaluate(`document.getElementById('sub').srcdoc = '<p>clip-nav</p>'`);
            await vi.waitFor(() => {
              const world = cdpPage.frame(childBefore.frameId)?.mainWorldId;
              if (world === undefined || world === worldBeforeClip) throw new Error('the child frame has not entered a new main world');
            });
          }
        }
        return origSend(method, params);
      }) as typeof cdpPage.session.send);
      await expect(
        opened.handle.artifacts!.screenshot!({ clip: { x: 99_999, y: 99_999, width: 10, height: 10 } }, call(2_000)),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(layoutMetricsCount).toBe(1);
      clipSpy.mockRestore();

      let timeoutAttempts = 0;
      const worldBeforeTimeout = cdpPage.frame(childBefore.frameId)?.mainWorldId;
      using timeoutSpy = vi.spyOn(cdpPage.session, 'send').mockImplementation((async (method: string, params?: unknown) => {
        if (method === 'Page.captureScreenshot') {
          timeoutAttempts += 1;
          if (timeoutAttempts === 1) {
            await tab.evaluate(`document.getElementById('sub').srcdoc = '<p>nav-before-timeout</p>'`);
            await vi.waitFor(() => {
              const world = cdpPage.frame(childBefore.frameId)?.mainWorldId;
              if (world === undefined || world === worldBeforeTimeout) throw new Error('the child frame has not entered a new main world');
            });
          } else {
            return new Promise(() => {});
          }
        }
        return origSend(method, params);
      }) as typeof cdpPage.session.send);
      await expect(
        opened.handle.artifacts!.screenshot!({}, call(2_000)),
      ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringContaining('withheld') });
      expect(timeoutAttempts).toBe(2);
      timeoutSpy.mockRestore();
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('lets a one-shot route replace itself during first-screen navigation', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const { handle, errors } = await openHandle(worker);
      const driver = driverOf(handle);
      await driver.route('/', async (route) => {
        await driver.unroute('/');
        await driver.route('/', async (next) => {
          await driver.unrouteAll();
          await next.fulfill({ body: 'second' });
        });
        await route.fulfill({ contentType: 'text/html', body: '<title>first</title>' });
      });
      await driver.shown.navigate('/', { timeout: 5000 });
      expect(await driver.shown.title()).toBe('first');
      const tab = await testPage(handle);
      expect(await tab.evaluate("fetch('/').then(r => r.text())")).toBe('second');
      expect(await tab.evaluate("fetch('/').then(r => r.text())")).toContain('<body>test</body>');
      expect(errors).toEqual([]);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it.each(['setup', 'route replay'])('keeps concurrent route changes during storage replacement: %s', async (phase) => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    let resume!: () => void;
    const held = new Promise<string>((resolve) => { resume = () => resolve(dir); });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      await surface.route('/old', (route) => route.fulfill({ body: 'stale' }), call());
      const saved = await surface.storage!.get(call());
      const addRoute = CdpNetworkManager.prototype.addRoute;
      using paused = phase === 'setup'
        ? vi.spyOn(CdpDownloadManager.prototype, 'configure').mockReturnValueOnce(held)
        : vi.spyOn(CdpNetworkManager.prototype, 'addRoute').mockImplementationOnce(async function (this: CdpNetworkManager, ...args) {
          await addRoute.apply(this, args);
          await held;
        });
      const replacement = surface.storage!.set(saved, call());
      await vi.waitFor(() => expect(paused).toHaveBeenCalledOnce());
      const changes = Promise.all([
        surface.unroute('/old'),
        surface.route('/new', (route) => route.fulfill({ body: 'fresh' }), call()),
      ]);
      if (phase === 'setup') await changes;
      else await new Promise<void>((resolve) => setImmediate(resolve));
      resume();
      await Promise.all([replacement, changes]);
      const tab = await testPage(surface);
      await tab.goto(app.origin);
      expect(await tab.evaluate("fetch('/old').then(r => r.json()).then(r => r.method)")).toBe('GET');
      expect(await tab.evaluate("fetch('/new').then(r => r.text())")).toBe('fresh');
    } finally {
      resume();
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('closes an app popup whose network setup failed', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      const main = await testPage(surface);
      await main.goto(app.origin);
      const setup = vi.spyOn(surface.network(), 'attachSession').mockRejectedValueOnce(new Error('setup failed'));
      expect(await main.evaluate("Boolean(window.popup = window.open('/popup'))")).toBe(true);
      await vi.waitFor(async () => expect(await main.evaluate('window.popup.closed')).toBe(true));
      expect(setup).toHaveBeenCalledOnce();
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('keeps applying scripts and clock changes when a background tab closes mid-call', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      const main = await testPage(surface);
      for (const method of ['addInitScript', 'applyClock'] as const) {
        const tab = await surface.openTab(call().signal);
        vi.spyOn(tab.page, method).mockImplementationOnce(async () => {
          await surface.closeTab(tab);
          throw new Error('session detached');
        });
        if (method === 'addInitScript') await surface.addInitScript('window.scriptRan = true');
        else await surface.clock({ method: 'setFixedTime', ms: 1234 });
      }
      await main.goto(app.origin);
      expect(await main.evaluate('[window.scriptRan, Date.now()]')).toEqual([true, 1234]);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('chains routes, splits cookies, serves a file, overrides requests and fetches upstream with browser-selected cookies', async () => {
    const { manager, errors } = network(true);
    await manager.attachSession(session);
    await navigate(session);
    const order: number[] = [];
    await manager.addRoute('/fixture', async (route) => {
      order.push(1);
      await route.fulfill({ json: { fake: true }, headers: { 'Set-Cookie': 'a=b\nc=d' } });
    }, call());
    await manager.addRoute('/fixture', async (route) => {
      order.push(2);
      await route.fallback();
    }, call());
    await manager.addRoute({ method: 'POST', url: '/fixture' }, (route) => route.abort(), call());
    expect(await evaluate("fetch('/fixture').then(r=>r.json())")).toEqual({ fake: true });
    expect(order).toEqual([2, 1]);
    expect((await getCookies(root, contextId)).map((item) => item.name).toSorted()).toEqual(['a', 'c']);
    await writeFile(path.join(dir, 'fixture.json'), '[2]');
    await manager.removeRoutes('/fixture');
    await manager.addRoute('/fixture', (route) => route.fulfill({ path: 'fixture.json' }), call());
    expect(await evaluate("fetch('/fixture').then(async r=>[r.headers.get('content-type'),await r.json()])")).toEqual(['application/json', [2]]);
    await writeFile(path.join(dir, 'setup.exe'), 'MZ');
    await manager.addRoute('/setup', (route) => route.fulfill({ path: 'setup.exe' }), call());
    expect(await evaluate("fetch('/setup').then(r=>r.headers.get('content-type'))")).toBe('application/x-msdownload');
    await manager.addRoute('/rewrite', (route) => route.continue({
      url: '/echo', method: 'PUT', headers: { 'X-Keep': 'yes', 'X-Gate': 'wrong', 'x-drop': undefined }, postData: 'body',
    }), call());
    expect(await evaluate("fetch('/rewrite',{method:'POST',body:'old'}).then(r=>r.json())")).toMatchObject({
      headers: { 'x-gate': 'open', 'x-keep': 'yes' }, method: 'PUT', body: 'body',
    });
    let intercepted: string | undefined;
    await manager.addRoute('/echo', async (route) => {
      intercepted = route.request.headers['cookie'];
      const response = await route.fetch();
      await route.fulfill({ body: await response.body() });
    }, call());
    const seen = manager.waitForRequest('/echo', undefined, call());
    expect(await evaluate("fetch('/echo').then(r=>r.json())")).toMatchObject({
      headers: { 'x-gate': 'open', cookie: expect.stringContaining('a=b') },
    });
    expect(intercepted).toContain('a=b');
    expect((await seen).headers['cookie']).toContain('a=b');
    await manager.addRoute('/redirect', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ json: { status: response.status, location: response.headers['location'] ?? '' } });
    }, call());
    expect(await evaluate("fetch('/redirect').then(r=>r.json())")).toEqual({ status: 302, location: '/echo' });
    await manager.clearRoutes();
    expect(await evaluate("fetch('/echo').then(r=>r.json())")).toMatchObject({ headers: { 'x-gate': 'open' } });
    expect(errors).toEqual([]);
  });

  it('decodes supported route.fetch encodings, keeps the upstream encoding headers, and rejects an undecodable body after storing its cookies', async () => {
    const { manager, errors } = network();
    await manager.attachSession(session);
    await navigate(session);
    await manager.addRoute('/compressed', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ headers: response.headers, body: await response.body() });
    }, call());
    await manager.addRoute('/encoded', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ json: {
        encoding: response.headers['content-encoding'] ?? null,
        length: response.headers['content-length'] ?? null,
        body: await response.text(),
      } });
    }, call());
    expect(await evaluate(`fetch('/compressed').then(async r => [
      r.headers.get('content-encoding'), r.headers.get('content-length'), await r.text()
    ])`)).toEqual(['gzip', String(gzipSync('żółw').byteLength), 'żółw']);
    expect(await evaluate("fetch('/encoded').then(r => r.json())")).toEqual({ encoding: 'custom', length: null, body: 'opaque' });
    await manager.addRoute('/corrupt', async (route) => {
      const body = await route.fetch().then((response) => response.text(), (cause: unknown) => String(cause));
      await route.fulfill({ body });
    }, call());
    expect(await evaluate("fetch('/corrupt').then(r => r.text())")).toContain("route.fetch failed: failed to decompress 'gzip' encoding: Error: incorrect header check");
    expect(await evaluate('document.cookie')).toContain('session=renewed');
    expect(errors).toEqual([]);
  });

  it('retries a failed Fetch.enable and serializes a concurrent disable behind its acknowledgment', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    const send = connection.send.bind(connection);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const calls: string[] = [];
    const spy = vi.spyOn(connection, 'send').mockImplementation(async (method, params, id) => {
      if (method === 'Fetch.enable' || method === 'Fetch.disable') {
        calls.push(method);
        if (calls.length === 1) throw new Error('enable failed');
        if (method === 'Fetch.enable') await held;
      }
      return send(method, params, id);
    });
    try {
      await expect(manager.addRoute('/failed', (route) => route.abort(), call())).rejects.toThrow('enable failed');
      const adding = manager.addRoute('/echo', (route) => route.abort(), call());
      await vi.waitFor(() => expect(calls).toEqual(['Fetch.enable', 'Fetch.enable']));
      const clearing = manager.clearRoutes();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toEqual(['Fetch.enable', 'Fetch.enable']);
      release();
      await Promise.all([adding, clearing]);
      expect(calls).toEqual(['Fetch.enable', 'Fetch.enable', 'Fetch.disable']);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('forwards omitted credentials and binary bodies unchanged and retries route.fetch only for scoped unauthenticated Basic 401s', async () => {
    const { manager, errors } = network(true);
    await manager.attachSession(session);
    await navigate(session);
    await evaluate("document.cookie = 'private=yes'");
    for (const pattern of ['/echo', '/bytes', '/bearer', '/unchallenged', '**/auth', '/refuse']) {
      await manager.addRoute(pattern, async (route) => {
        const response = await route.fetch();
        await route.fulfill({ status: response.status, body: await response.body() });
      }, call());
    }
    const headers = await evaluate("fetch('/echo', {credentials:'omit'}).then(r=>r.json()).then(r=>r.headers)");
    expect(headers).toMatchObject({ 'x-gate': 'open' });
    expect(headers).not.toHaveProperty('cookie');
    expect(await evaluate("fetch('/bytes',{method:'POST', body:new Uint8Array([0,128,255])}).then(r=>r.arrayBuffer()).then(b=>[...new Uint8Array(b)])"))
      .toEqual([0, 128, 255]);
    expect(await evaluate("fetch('/bearer').then(r=>r.status)")).toBe(401);
    expect(await evaluate("fetch('/unchallenged').then(r=>r.status)")).toBe(401);
    expect(await evaluate("fetch('/auth',{headers:{Authorization:'Bearer token'}}).then(r=>r.status)")).toBe(401);
    expect(app.auth).toEqual([undefined, undefined, 'Bearer token']);
    expect(await evaluate("fetch('/auth').then(r=>r.status)")).toBe(200);
    expect(app.auth.slice(3)).toEqual([undefined, 'Basic YTpi']);
    const before = app.hits.filter((url) => url === '/refuse').length;
    expect(await evaluate("fetch('/refuse').then(r=>r.status)")).toBe(401);
    expect(app.hits.filter((url) => url === '/refuse')).toHaveLength(before + 2);
    await navigate(session, other.origin);
    expect(await evaluate("fetch('/auth').then(r=>r.status)")).toBe(401);
    expect(other.auth).toEqual([undefined]);
    expect(errors).toEqual([]);
  });

  it('refuses a request with missing upload bytes instead of forwarding a partial body', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    let rejected: unknown;
    await manager.addRoute('/missing', async (route) => {
      rejected = await route.fetch().catch((cause: unknown) => cause);
      await route.abort();
    }, call());
    session.emit('Fetch.requestPaused', {
      requestId: 'missing', frameId: targetId, request: {
        url: resolveUrl('/missing'), headers: {}, method: 'POST', hasPostData: true, postDataEntries: [{}],
      },
    });
    await vi.waitFor(() => expect(rejected).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('body bytes') }));
    expect(app.hits).not.toContain('/missing');
  });

  it('scopes headers and authentication to the configured origin and cancels rejected challenges without retrying', async () => {
    const { manager, errors } = network(true);
    await manager.attachSession(session);
    await navigate(session, other.origin);
    expect(await evaluate("fetch('/auth').then(r=>r.status)")).toBe(401);
    expect(other.auth).toEqual([undefined]);
    expect(await evaluate("fetch('/echo').then(r=>r.json()).then(e=>e.headers['x-gate'])")).toBeUndefined();
    await navigate(session);
    expect(await evaluate("fetch('/auth').then(r=>r.status)")).toBe(200);
    expect(app.auth).toEqual([undefined, 'Basic YTpi']);
    const before = app.hits.filter((url) => url === '/refuse').length;
    expect(await evaluate("fetch('/refuse').then(r=>r.status)")).toBe(401);
    expect(app.hits.filter((url) => url === '/refuse')).toHaveLength(before + 2);
    expect(errors).toEqual([]);
  });

  it('answers a preflight once and rejects a second decision without changing the fulfilled response', async () => {
    const { manager, errors } = network();
    await manager.attachSession(session);
    await navigate(session);
    const url = other.origin + '/mock';
    const methods: string[] = [];
    await manager.addRoute(url, async (route) => {
      methods.push(route.request.method);
      await route.fulfill({ status: 430, body: 'mocked' });
      await expect(route.continue()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }, call());
    const response = manager.waitForResponse(url, undefined, call());
    expect(await evaluate(`fetch('${url}', {method:'PUT', headers:{'X-Test':'a'}, credentials:'include'})
      .then(async r=>[r.statusText, await r.text()])`)).toEqual(['Unknown', 'mocked']);
    expect(methods).toEqual(['PUT']);
    expect(await response).toMatchObject({ status: 430, request: { method: 'PUT' } });
    expect(await (await response).text()).toBe('mocked');
    expect(errors).toEqual([]);
  });

  it('forwards unmatched CORS preflights upstream with and without scoped headers', async () => {
    const { manager, errors } = network();
    await manager.attachSession(session);
    await navigate(session);
    await manager.addRoute('/unrelated-image.png', (route) => route.abort(), call());
    other.preflights.length = 0;
    const url = other.origin + '/cors-dynamic';
    expect(await evaluate(`fetch('${url}', {method:'POST', headers:{'X-Custom':'1'}, body:'hi'}).then(r=>r.json())`)).toMatchObject({
      method: 'POST',
      headers: { 'x-custom': '1' },
    });
    expect(other.preflights).toEqual([{ url: '/cors-dynamic', method: 'POST', headers: 'x-custom' }]);

    await manager.detachSession(session);
    const scoped = new CdpNetworkManager({
      projectPath: (file) => path.join(dir, file),
      resolveUrl,
      headers: { 'x-gate': 'allowed' },
      credentialScope: new Set([app.origin, other.origin]),
      handlers: new BackgroundHandlers((cause) => errors.push(cause)),
      step: (_options, run) => (...args) => run(call(), ...args),
      onDisconnect: (handler) => connection.onClose(handler),
    });
    await scoped.attachSession(session);
    other.preflights.length = 0;
    expect(await evaluate(`fetch('${url}', {headers:{'X-Inventory':'available'}}).then(r=>r.json())`)).toMatchObject({
      method: 'GET',
      headers: { 'x-inventory': 'available', 'x-gate': 'allowed' },
    });
    expect(other.preflights).toEqual([{ url: '/cors-dynamic', method: 'GET', headers: 'x-inventory' }]);
    expect(errors).toEqual([]);
  });

  it('scopes configured request headers to each redirect hop and routes only the first', async () => {
    const { manager, errors } = network(true);
    await manager.attachSession(session);
    await navigate(session);
    await manager.addRoute('/redir', (route) => route.fulfill({ status: 307, headers: { location: '/echo' } }), call());
    expect(await evaluate("fetch('/redir').then(r=>r.json())")).toMatchObject({
      method: 'GET',
      headers: { 'x-gate': 'open' },
    });
    await manager.addRoute('**/echo', (route) => route.fulfill({ json: { intercepted: true } }), call());
    await navigate(session, app.origin + '/cross');
    expect(await evaluate('JSON.parse(document.body.innerText).headers["x-gate"]')).toBeUndefined();
    await navigate(session, other.origin + '/cross');
    expect(await evaluate('JSON.parse(document.body.innerText).headers["x-gate"]')).toBe('open');
    expect(errors).toEqual([]);
  });

  it('leaves the headers of the page and of a route on a redirect that drops the configured ones', async () => {
    const { manager, errors } = network(true, { 'User-Agent': 'gatekeeper' });
    await manager.attachSession(session);
    await navigate(session);
    const agent = await evaluate('navigator.userAgent');
    const echoed = `fetch('/cross-cors', {headers:{'X-Gate':'page'}}).then(r=>r.json()).then(r=>r.headers)`;
    const seen = manager.waitForRequest(other.origin + '/cors-dynamic', undefined, call());
    expect(await evaluate(echoed)).toMatchObject({ 'x-gate': 'page', 'user-agent': agent });
    expect((await seen).headers).toMatchObject({ 'x-gate': 'page', 'user-agent': agent });

    await manager.addRoute('/cross-cors', (route) => route.continue({ headers: { ...route.request.headers, 'X-Added': 'yes' } }), call());
    const copied = await evaluate(echoed) as Record<string, string>;
    expect([copied['x-added'], copied['x-gate'], copied['user-agent']]).toEqual(['yes', undefined, agent]);
    await manager.clearRoutes();
    await manager.addRoute('/cross-cors', (route) => route.continue({ headers: { ...route.request.headers, 'X-Gate': 'route' } }), call());
    expect(await evaluate(echoed)).toMatchObject({ 'x-gate': 'route' });
    expect(errors).toEqual([]);
  });

  it('matches a rewritten response and lets Chromium supply fresh cookies and the host', async () => {
    const { manager, errors } = network();
    await manager.attachSession(session);
    await navigate(session);
    await evaluate("document.cookie = 'version=old'");
    await manager.addRoute('/rewrite', async (route) => {
      await evaluate("cookieStore.set('version', 'new')");
      await route.continue({ url: '/echo', headers: { ...route.request.headers, Host: 'invalid', Cookie: 'forged' } });
    }, call());
    const response = manager.waitForResponse('/echo', undefined, call());
    expect(await evaluate("fetch('/rewrite').then(r=>r.json())")).toMatchObject({
      headers: { cookie: 'version=new', host: new URL(app.origin).host },
    });
    expect((await response).url).toBe(resolveUrl('/echo'));
    expect(errors).toEqual([]);
  });

  it('recognizes a worker redirect when only the Network ID survives across origins', async () => {
    const { manager } = network(true, { 'Content-Location': '/orders' });
    const worker = connection.session('redirect-worker');
    await manager.attachSession(session);
    await manager.attachSession(worker, 'worker');
    const routed: string[] = [];
    await manager.addRoute(/\/(cross|echo)$/, (route) => {
      routed.push(route.request.url);
      return route.continue({ headers: { ...route.request.headers, 'Content-Language': 'fr' } });
    }, call());
    using send = vi.spyOn(connection, 'send').mockResolvedValue({});
    const first = { url: resolveUrl('/cross'), method: 'POST', headers: { 'content-type': 'text/plain' } };
    const second = { url: other.origin + '/cross', method: 'GET', headers: { 'x-gate': 'open' } };
    const third = { url: resolveUrl('/echo'), method: 'GET', headers: {} };
    const requestId = 'worker-request';
    const initiator = { type: 'script' };
    worker.emit('Network.requestWillBeSent', { requestId, request: first, initiator });
    session.emit('Fetch.requestPaused', { requestId: 'first', networkId: requestId, request: first });
    worker.emit('Network.requestWillBeSent', {
      requestId, request: second, initiator, redirectResponse: { url: first.url, status: 302, headers: {} },
    });
    session.emit('Fetch.requestPaused', { requestId: 'second', networkId: requestId, request: second });
    worker.emit('Network.requestWillBeSent', {
      requestId, request: third, initiator, redirectResponse: { url: second.url, status: 302, headers: {} },
    });
    session.emit('Fetch.requestPaused', { requestId: 'third', networkId: requestId, request: third });
    worker.emit('Network.loadingFinished', { requestId });
    expect(routed).toEqual([first.url]);
    expect(send, 'The redirected GET must drop the copied Content-Type and the configured headers').toHaveBeenCalledWith('Fetch.continueRequest', {
      requestId: 'second', headers: [{ name: 'content-language', value: 'fr' }],
    }, session.sessionId);
    expect(send).toHaveBeenCalledWith('Fetch.continueRequest', {
      requestId: 'third',
      headers: [
        { name: 'content-language', value: 'fr' },
        { name: 'x-gate', value: 'open' },
        { name: 'content-location', value: '/orders' },
      ],
    }, session.sessionId);
    expect(manager['sessions'].get(session)?.redirects.size).toBe(0);
    connection.detachSession(worker.sessionId);
  });

  it('strips the configured headers a browser carries onto a cross-origin redirect hop', async () => {
    const { manager } = network(true, { 'User-Agent': 'gatekeeper', Authorization: 'Basic gate' });
    await manager.attachSession(session);
    using send = vi.spyOn(connection, 'send').mockResolvedValue({});
    const first = { url: resolveUrl('/sign-in'), method: 'GET', headers: { 'User-Agent': 'browser', Authorization: 'Bearer page' } };
    const second = {
      url: other.origin + '/authorize', method: 'GET',
      headers: { Accept: '*/*', 'X-Gate': 'open', 'User-Agent': 'gatekeeper', Authorization: 'Basic gate' },
    };
    const requestId = 'carried-redirect';
    session.emit('Network.requestWillBeSent', { requestId, request: first, initiator: { type: 'script' } });
    session.emit('Fetch.requestPaused', { requestId: 'first', networkId: requestId, request: first });
    session.emit('Fetch.requestPaused', { requestId: 'second', networkId: requestId, redirectedRequestId: 'first', request: second });
    session.emit('Fetch.requestPaused', { requestId: 'third', networkId: requestId, redirectedRequestId: 'second', request: second });
    session.emit('Network.loadingFinished', { requestId });
    session.emit('Fetch.requestPaused', {
      requestId: 'preflight', networkId: 'preflight',
      request: { ...second, method: 'OPTIONS', headers: { Accept: '*/*', 'Access-Control-Request-Method': 'GET', 'User-Agent': 'gatekeeper' } },
    });
    for (const id of ['second', 'third']) {
      expect(send).toHaveBeenCalledWith('Fetch.continueRequest', {
        requestId: id, headers: [{ name: 'accept', value: '*/*' }, { name: 'user-agent', value: 'browser' }],
      }, session.sessionId);
    }
    expect(send).toHaveBeenCalledWith('Fetch.continueRequest', {
      requestId: 'preflight',
      headers: expect.arrayContaining([{ name: 'access-control-request-method', value: 'GET' }, { name: 'user-agent', value: 'browser' }]),
    }, session.sessionId);
  });

  it('continues a cross-origin redirect hop paused before Chromium announces it, without routing it', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    const routed: string[] = [];
    await manager.addRoute('**/*', (route) => {
      routed.push(route.request.url);
      return route.continue();
    }, call());
    using send = vi.spyOn(connection, 'send').mockResolvedValue({});
    const first = { url: resolveUrl('/orders'), method: 'POST', headers: {}, postData: 'sku=1' };
    const second = { ...first, url: other.origin + '/eu/orders' };
    const requestId = 'cross-origin-redirect';
    const initiator = { type: 'script' };
    session.emit('Network.requestWillBeSent', { requestId, request: first, initiator });
    session.emit('Fetch.requestPaused', { requestId: 'first', networkId: requestId, request: first });
    session.emit('Fetch.requestPaused', { requestId: 'second', networkId: requestId, request: second });
    session.emit('Network.requestWillBeSent', {
      requestId, request: second, initiator, redirectResponse: { url: first.url, status: 307, headers: {} },
    });
    session.emit('Network.loadingFinished', { requestId });
    expect(routed).toEqual([first.url]);
    expect(send).toHaveBeenCalledWith('Fetch.continueRequest', { requestId: 'second' }, session.sessionId);
  });

  it('reads and releases an iframe document that finishes in a different renderer', async () => {
    const { manager } = network(true);
    await navigate(session);
    await manager.attachSession(session);
    await session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    const url = other.origin.replace('127.0.0.1', 'localhost') + '/';
    const response = manager.waitForResponse(url, undefined, call());
    const [attached] = await Promise.all([
      session.once('Target.attachedToTarget', (event) => event.targetInfo.type === 'iframe'),
      evaluate(`const frame = document.createElement('iframe'); frame.src = ${JSON.stringify(url)}; document.body.append(frame)`),
    ]);
    const frame = connection.session(attached.sessionId);
    await Promise.all([frame.send('Network.enable'), manager.attachSession(frame), frame.send('Runtime.runIfWaitingForDebugger')]);
    expect(await (await response).text()).toBe('<html><body>test</body></html>');
    for (const state of manager['sessions'].values()) {
      expect(state.requests.size).toBe(0);
      expect(state.paused.size).toBe(0);
      expect(state.fetchIds.size).toBe(0);
      expect(state.redirects.size).toBe(0);
    }
  });

  it('settles pending bodies on cross-session failure and on detach', async () => {
    const { manager } = network();
    const child = (await page(contextId)).session;
    await Promise.all([manager.attachSession(session), manager.attachSession(child)]);
    const url = resolveUrl('/pending-frame');
    const start = (requestId: string) => {
      const result = manager.waitForResponse(url, undefined, call());
      session.emit('Network.requestWillBeSent', { requestId, request: { url, method: 'GET', headers: {} }, initiator: { type: 'other' } });
      session.emit('Network.responseReceived', { requestId, response: { url, status: 200, headers: {} } });
      return result;
    };
    const failed = await start('failed');
    child.emit('Network.loadingFailed', { requestId: 'failed', errorText: 'net::ERR_ABORTED' });
    await expect(failed.text()).rejects.toThrow('net::ERR_ABORTED');
    expect(manager['sessions'].get(session)?.requests.size).toBe(0);
    const pending = await start('pending');
    for (const tab of [child, session]) await root.send('Target.detachFromTarget', { sessionId: tab.sessionId });
    await expect(pending.text()).rejects.toThrow('session detached');
    expect(manager['sessions'].size).toBe(0);
  });

  it('observes and intercepts requests in separate renderer processes', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    await navigate(session);
    const frame = await otherFrame(session);
    await manager.attachSession(frame);
    await manager.addRoute('**/frame-data', (route) => route.fulfill({ body: new Uint8Array([255, 1, 0]) }), call());
    const wait = manager.waitForResponse('**/frame-data', undefined, call());
    expect(await evaluate("fetch('/frame-data').then(r=>r.arrayBuffer()).then(b=>[...new Uint8Array(b)])", frame)).toEqual([255, 1, 0]);
    expect(await (await wait).body()).toEqual(Buffer.from([255, 1, 0]));
    await manager.detachSession(frame);
    expect(await evaluate("fetch('/frame-data').then(r=>r.json()).then(r=>r.method)", frame)).toBe('GET');
  });

  it('aborts undecided and throwing routes, reports a double decision, and resumes after removing routes', async () => {
    const { manager, errors } = network();
    await manager.attachSession(session);
    await navigate(session);
    const abort = vi.fn();
    manager.onRouteAbort(abort);
    await manager.addRoute('/stop', (route) => route.abort(), call());
    await manager.addRoute('/forgot', () => {}, call());
    await manager.addRoute('/throw', () => { throw new Error('route failed'); }, call());
    await manager.addRoute('/twice', async (route) => { await route.abort(); await route.fallback(); }, call());
    for (const name of ['stop', 'forgot', 'throw', 'twice']) {
      expect(await evaluate(`fetch('/${name}').catch(()=>'failed')`)).toBe('failed');
    }
    await vi.waitFor(() => expect(errors).toHaveLength(3));
    expect(errors.map(String)).toEqual([expect.stringContaining('returned without'), expect.stringContaining('route failed'), expect.stringContaining('already decided')]);
    expect(abort).toHaveBeenCalledTimes(4);
    await manager.clearRoutes();
    expect(await evaluate("fetch('/stop').then(r=>r.status)")).toBe(200);
  });

  it('matches other tabs, waits for streamed bodies, preserves predicate failures and applies offline state', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    await manager.setOffline(true);
    const second = await page(contextId);
    await manager.attachSession(second.session);
    expect(await evaluate('navigator.onLine', second.session)).toBe(false);
    await manager.setOffline(false);
    await navigate(second.session);
    const request = manager.waitForRequest({ method: 'post', url: '**/slow' }, undefined, call());
    const response = manager.waitForResponse('/slow', undefined, call());
    const sent = evaluate("fetch('/slow',{method:'POST',body:'data'}).then(r=>r.text())", second.session);
    expect(await request).toMatchObject({ method: 'POST', postData: 'data' });
    const received = await response;
    expect(received.request.postData).toBe('data');
    expect(await received.text()).toEqual('startend');
    (await received.body()).fill(0);
    expect(await received.text()).toEqual(await sent);
    const failure = new Error('inside predicate');
    const failed = manager.waitForRequest(() => { throw failure; }, undefined, call()).catch((cause: unknown) => cause);
    const cut = manager.waitForResponse('/cut', undefined, call());
    await evaluate("fetch('/cut').then(r=>r.text()).catch(()=>null)", second.session);
    expect(await failed).toBe(failure);
    await expect((await cut).body()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('ERR_CONTENT_LENGTH_MISMATCH') });
    const redirect = manager.waitForResponse('/redirect', undefined, call());
    await evaluate("fetch('/redirect').then(r=>r.status)", second.session);
    await expect((await redirect).body()).rejects.toThrow('unavailable for redirect');
    await expect(manager.waitForRequest('/never', undefined, call(30))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await manager.detachSession(second.session);
  });

  it('returns the accepted predicate view and cancels pending reads of other responses', async () => {
    const { manager } = network();
    await manager.attachSession(session);
    await navigate(session);
    let seen: unknown;
    let rejected: unknown;
    const waiting = manager.waitForResponse(async (response) => {
      if (response.url.endsWith('/endless')) {
        await response.text().catch((cause: unknown) => { rejected = cause; });
        return false;
      }
      if (!response.url.endsWith('/echo')) return false;
      seen = response;
      return (await response.json<{ method: string }>()).method === 'GET';
    }, undefined, call());
    await evaluate("fetch('/endless').then(()=>fetch('/echo')).then(r=>r.json())");
    expect(await waiting).toBe(seen);
    await vi.waitFor(() => expect(rejected).toMatchObject({ code: 'CANCELLED' }));
  });

  it('filters host, path and secure cookies and clears only matching keys in the requested context', async () => {
    const sibling = await context();
    for (const id of [contextId, sibling]) {
      await setCookies(root, id, [
        { name: 'token', value: 'secret', url: '/admin/login', httpOnly: true },
        { name: 'token', value: 'other', url: '/' },
        { name: 'scope', value: 'one', domain: '.example.test', path: '/app' },
        { name: 'host', value: 'one', domain: 'example.test' },
        { name: 'secure', value: 'one', domain: 'example.test', secure: true },
      ], () => app.origin, resolveUrl);
    }
    const names = async (url: string) => (await getCookies(root, contextId, [url])).map(({ name }) => name).toSorted();
    expect(await getCookies(root, contextId, [])).toEqual([]);
    expect(await names('http://example.test/application')).toEqual(['host']);
    expect(await names('http://child.example.test/app/a')).toEqual(['scope']);
    expect(await names('https://example.test/app')).toEqual(['host', 'scope', 'secure']);
    await clearCookies(root, contextId, { name: /token/g, domain: '127.0.0.1', path: /^\/admin/ });
    expect(await getCookies(root, contextId, [resolveUrl('/admin/login')])).toEqual([expect.objectContaining({ value: 'other', sameSite: 'Lax' })]);
    await clearCookies(root, contextId);
    expect(await getCookies(root, contextId)).toEqual([]);
    expect(await getCookies(root, sibling)).toHaveLength(5);
  });

  it('round-trips cookies, local storage, compound indexes and encoded IndexedDB records without touching the network', async () => {
    await navigate(session);
    await evaluate(`(async () => {
      document.cookie = 'test=yes';
      localStorage.setItem('theme', 'dark');
      await new Promise((resolve, reject) => {
        const open = indexedDB.open('notes', 2);
        open.onupgradeneeded = () => {
          const store = open.result.createObjectStore('notes', {keyPath: 'id', autoIncrement: true});
          store.createIndex('compound',['topic', 'title'],{unique:true});
          store.add({topic:'news', title:'one'});
          open.result.createObjectStore('bytes').add({data: new Uint8Array([0,255]), at:new Date(123), labels:new Set(['a'])}, 'k');
        };
        open.onsuccess = () => { open.result.close(); resolve(); };
        open.onerror = () => reject(open.error);
      });
    })()`);
    const state = await exportStorageState(connection, contextId, [session, session]);
    expect(state.cookies).toMatchObject([{ name: 'test', value: 'yes' }]);
    expect(state.origins).toMatchObject([{
      origin: app.origin, localStorage: [{ name: 'theme', value: 'dark' }],
      indexedDB: [{ name: 'notes', version: 2, stores: [
        { name: 'bytes', records: [{ key: 'k', valueEncoded: { id: 1, o: [
          { k: 'data', v: { ta: { b: 'AP8=', k: 'ui8' } } },
          { k: 'at', v: { d: new Date(123).toJSON() } },
          { k: 'labels', v: { id: 2, s: ['a'] } },
        ] } }] },
        { name: 'notes', keyPath: 'id', indexes: [{ keyPathArray: ['topic', 'title'] }], records: [{ value: { topic: 'news', id: 1 } }] },
      ] }],
    }]);
    const restored = await context();
    const before = app.hits.filter((url) => url === '/').length;
    await importStorageState(connection, restored, parseStorageState(await serializeStorageState(state).text()));
    expect(app.hits.filter((url) => url === '/')).toHaveLength(before);
    const tab = await page(restored);
    await navigate(tab.session);
    expect(await exportStorageState(connection, restored, [tab.session])).toEqual(state);
    await expect(importStorageState(connection, restored, {
      cookies: [], origins: [{ origin: 'data:text/plain,secret', localStorage: [{ name: 'secret', value: 'token' }] }],
    })).rejects.toMatchObject({ code: 'SESSION_INVALID', message: 'the browser rejected the saved storage state' });
    expect(() => parseStorageState('bad')).toThrow('not JSON');
    expect(() => parseStorageState('{}')).toThrow('unsupported');
    expect(() => parseStorageState('{"format":"playwright-storage-state","version":3,"state":{"cookies":[],"origins":[]}}')).toThrow('unsupported');
    expect(parseStorageState('{"format":"playwright-storage-state","version":1,"state":{"cookies":[],"origins":[]}}')).toEqual({ cookies: [], origins: [] });
    expect(JSON.parse(await serializeStorageState(state).text())).toMatchObject({ format: 'playwright-storage-state', version: 2 });
    expect(() => parseStorageState('{"format":"playwright-storage-state","version":1,"state":"secret"}')).toThrow('not a storage-state object');
    const opfsState = JSON.stringify({ format: 'playwright-storage-state', version: 1, state: { cookies: [], origins: [{ origin: app.origin, localStorage: [], opfs: [{}] }] } });
    expect(() => parseStorageState(opfsState, { allowOpfs: false })).toThrow('not a storage-state object');
    expect(() => parseStorageState(opfsState)).not.toThrow();
  });

  it('restores IndexedDB Blob and File bytes, metadata and shared references', async () => {
    await navigate(session);
    await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('assets');
      open.onupgradeneeded = () => {
        const blob = new Blob([new Uint8Array([0, 255, 7])], {type:'image/png'});
        const file = new File([blob], 'photo.png', {type:'image/png', lastModified:12345});
        open.result.createObjectStore('images').add({blob, file, copy:blob}, 'key');
      };
      open.onsuccess = () => { open.result.close(); resolve(true); };
      open.onerror = () => reject(open.error);
    })`);
    const saved = await exportStorageState(connection, contextId, [session]);
    const restored = await context();
    await importStorageState(connection, restored, parseStorageState(await serializeStorageState(saved).text()));
    const tab = await page(restored);
    await navigate(tab.session);
    expect(await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('assets');
      open.onsuccess = () => {
        const read = open.result.transaction('images').objectStore('images').get('key');
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      };
      open.onerror = () => reject(open.error);
    }).then(async ({blob, file, copy}) => [
      blob.constructor.name, blob.type, [...new Uint8Array(await blob.arrayBuffer())], blob === copy,
      file.constructor.name, file.name, file.type, file.lastModified, [...new Uint8Array(await file.arrayBuffer())]
    ])`, tab.session)).toEqual(['Blob', 'image/png', [0, 255, 7], true, 'File', 'photo.png', 'image/png', 12345, [0, 255, 7]]);
  });

  it('preserves invalid Dates and sparse array holes across IndexedDB snapshots', async () => {
    await navigate(session);
    await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('edge-values');
      open.onupgradeneeded = () => {
        const sparse = new Array(3);
        sparse[0] = undefined;
        sparse[2] = 1;
        const when = new Date(1700000000000);
        open.result.createObjectStore('items').add({ invalid: new Date(NaN), sparse, when, byDate: new Map([[when, 'meeting']]) }, 'key');
      };
      open.onsuccess = () => { open.result.close(); resolve(true); };
      open.onerror = () => reject(open.error);
    })`);
    const saved = await exportStorageState(connection, contextId, [session]);
    const restored = await context();
    await importStorageState(connection, restored, parseStorageState(await serializeStorageState(saved).text()));
    const tab = await page(restored);
    await navigate(tab.session);
    expect(await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('edge-values');
      open.onsuccess = () => {
        const read = open.result.transaction('items').objectStore('items').get('key');
        read.onsuccess = () => resolve({
          isDate: read.result.invalid instanceof Date,
          isNaN: Number.isNaN(read.result.invalid.getTime()),
          length: read.result.sparse.length,
          has0: 0 in read.result.sparse,
          v0: read.result.sparse[0] === undefined,
          has1: 1 in read.result.sparse,
          has2: 2 in read.result.sparse,
          v2: read.result.sparse[2],
          sharedDate: read.result.byDate.get(read.result.when),
        });
        read.onerror = () => reject(read.error);
      };
      open.onerror = () => reject(open.error);
    })`, tab.session)).toEqual({ isDate: true, isNaN: true, length: 3, has0: true, v0: true, has1: false, has2: true, v2: 1, sharedDate: 'meeting' });
  });

  it('preserves shared ArrayBuffer references and view offsets across IndexedDB snapshots', async () => {
    await navigate(session);
    await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('shared-views');
      open.onupgradeneeded = () => {
        const ab = new Uint8Array([10, 20, 30, 40]).buffer;
        const full = new Uint8Array(ab);
        const slice = new Uint8Array(ab, 1, 2);
        const dv = new DataView(ab, 1, 2);
        const sparse = new Array(3);
        sparse[0] = 'a';
        sparse[2] = 'c';
        open.result.createObjectStore('views').add(
          { ab, full, slice, dv, same: slice, status: 'hole', map: new Map([['kind', 'hole']]), sparse },
          'key',
        );
      };
      open.onsuccess = () => { open.result.close(); resolve(true); };
      open.onerror = () => reject(open.error);
    })`);
    const saved = await exportStorageState(connection, contextId, [session]);
    const restored = await context();
    await importStorageState(connection, restored, parseStorageState(await serializeStorageState(saved).text()));
    const tab = await page(restored);
    await navigate(tab.session);
    expect(await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('shared-views');
      open.onsuccess = () => {
        const read = open.result.transaction('views').objectStore('views').get('key');
        read.onsuccess = () => {
          const { ab, full, slice, dv, same } = read.result;
          slice[0] = 99;
          resolve({
            sameAb: full.buffer === ab && slice.buffer === ab && dv.buffer === ab,
            sameView: slice === same,
            sliceOffset: slice.byteOffset,
            sliceLen: slice.byteLength,
            dvOffset: dv.byteOffset,
            dvLen: dv.byteLength,
            propagated: full[1] === 99 && dv.getUint8(0) === 99,
            tail: [...slice],
          });
        };
        read.onerror = () => reject(read.error);
      };
      open.onerror = () => reject(open.error);
    })`, tab.session)).toEqual({
      sameAb: true,
      sameView: true,
      sliceOffset: 1,
      sliceLen: 2,
      dvOffset: 1,
      dvLen: 2,
      propagated: true,
      tail: [99, 30],
    });
  });

  it('rejects unsupported kinds without echoing snapshot text, invalid Base64, bad refs, null offsets, and misaligned lengths with SESSION_INVALID', async () => {
    const makeSnapshot = (valueEncoded: unknown) => parseStorageState(JSON.stringify({
      format: 'playwright-storage-state',
      version: 1,
      state: {
        cookies: [],
        origins: [{
          origin: app.origin,
          localStorage: [],
          indexedDB: [{
            name: 'bad-ta',
            version: 1,
            stores: [{
              name: 's',
              autoIncrement: false,
              indexes: [],
              records: [{ key: 'k', valueEncoded }],
            }],
          }],
        }],
      },
    }));
    const validBuf = { ab: { b: Buffer.from([1, 2, 3, 4]).toString('base64') } };
    const cases = {
      badRef: makeSnapshot({ ta: { k: 'ui8', buf: { ref: 999 }, o: 0, l: 2 } }),
      badRefWithInline: makeSnapshot({ ta: { k: 'ui8', buf: { ref: 999, ab: validBuf.ab }, o: 0, l: 2 } }),
      badBackingBase64: makeSnapshot({ ta: { k: 'ui8', buf: { ab: { b: '!' } } } }),
      nullAbBytes: makeSnapshot({ ab: { b: null } }),
      nullBackingAbBytes: makeSnapshot({ ta: { k: 'ui8', buf: { ab: { b: null } } } }),
      badAlign: makeSnapshot({ ta: { k: 'ui16', buf: { ab: { b: Buffer.from([1, 2, 3]).toString('base64') } }, o: 0, l: 3 } }),
      badBounds: makeSnapshot({ ta: { k: 'ui8', buf: validBuf, o: 2, l: 4 } }),
      nullOffsets: makeSnapshot({ ta: { k: 'ui8', buf: validBuf, o: null, l: null } }),
      badBase64: makeSnapshot({ ta: { k: 'ui8', b: 'AQ@@ID' } }),
    };
    const target = await context();
    for (const snapshot of Object.values(cases)) {
      await expect(importStorageState(connection, target, snapshot)).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    }
    const secretKind = makeSnapshot({ ta: { k: 'secret-kind-token', b: Buffer.from([1, 2]).toString('base64') } });
    const failure: unknown = await importStorageState(connection, target, secretKind).catch((caught: unknown) => caught);
    expect(failure).toMatchObject({ code: 'SESSION_INVALID', message: expect.not.stringContaining('secret-kind-token') });
  });

  it('excludes third-party and unverified live frames from storage export while keeping first-party tabs', async () => {
    await navigate(session);
    const frame = await otherFrame(session);
    await evaluate("localStorage.setItem('token', 'third-party')", frame);
    expect((await exportStorageState(connection, contextId, [session, frame])).origins).toEqual([]);

    const failingFrame = Object.assign(Object.create(Object.getPrototypeOf(frame)), frame, {
      send: (method: string, params?: unknown) =>
        method === 'Storage.getStorageKeyForFrame'
          ? Promise.reject(new Error('storage key lookup failed'))
          : (frame.send as (m: string, p?: unknown) => Promise<unknown>)(method, params),
    }) as typeof frame;
    expect((await exportStorageState(connection, contextId, [session, failingFrame])).origins).toEqual([]);

    const origin = other.origin.replace('127.0.0.1', 'localhost');
    const firstParty = await page(contextId);
    await navigate(firstParty.session, origin);
    await evaluate("localStorage.setItem('token', 'first-party')", firstParty.session);
    const both = await exportStorageState(connection, contextId, [session, frame, firstParty.session]);
    expect(both.origins).toMatchObject([{ origin, localStorage: [{ name: 'token', value: 'first-party' }] }]);
  });

  it('reads an origin in the background when its tab moves to another origin during the read', async () => {
    await navigate(session);
    await evaluate("localStorage.setItem('token', 'saved')");
    let left = false;
    const leaving = Object.assign(Object.create(Object.getPrototypeOf(session)), session, {
      send: async (method: string, params?: unknown) => {
        if (method === 'Page.createIsolatedWorld' && !left) {
          left = true;
          await navigate(session, other.origin.replace('127.0.0.1', 'localhost'));
        }
        return (session.send as (m: string, p?: unknown) => Promise<unknown>)(method, params);
      },
    }) as typeof session;
    const { origins } = await exportStorageState(connection, contextId, [leaving]);
    expect(left).toBe(true);
    expect(origins).toMatchObject([{ origin: app.origin, localStorage: [{ name: 'token', value: 'saved' }] }]);
  });

  it('exports local storage and IndexedDB after closing the last tab and before reopening a restored origin', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const { handle, events } = await openHandle(worker);
      const tab = await testPage(handle);
      await tab.goto(app.origin);
      await tab.evaluate(async () => {
        localStorage.setItem('token', 'saved');
        await new Promise<void>((resolve, reject) => {
          const open = indexedDB.open('login');
          open.addEventListener('upgradeneeded', () => open.result.createObjectStore('tokens').add('saved', 'key'));
          open.addEventListener('success', () => { open.result.close(); resolve(); });
          open.addEventListener('error', () => reject(open.error));
        });
      });
      await handle.closeApp(call());
      const hits = app.hits.filter((url) => url === '/').length;
      const navigations = events.filter((event) => event.type === 'navigation');
      const saved = await handle.storage!.get(call());
      const state = parseStorageState(await saved.data.text());
      expect(state.origins).toMatchObject([{
        origin: app.origin, localStorage: [{ name: 'token', value: 'saved' }],
        indexedDB: [{ name: 'login', stores: [{ name: 'tokens', records: [{ key: 'key', value: 'saved' }] }] }],
      }]);
      await handle.storage!.set(saved, call());
      expect(parseStorageState(await (await handle.storage!.get(call())).data.text())).toEqual(state);
      expect(app.hits.filter((url) => url === '/')).toHaveLength(hits);
      expect(events.filter((event) => event.type === 'navigation')).toEqual(navigations);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it.skipIf(process.platform === 'win32')('shares an async ffmpeg probe and lets one recording cancel independently', async () => {
    const binaries = new Ffmpeg();
    const env = { E2E_BROWSERS_PATH: dir };
    const executable = path.join(dir, 'ffmpeg');
    await writeFile(executable, `#!/bin/sh
echo probe >> "$0.log"
sleep 0.2
echo libvpx-vp9
`, { mode: 0o755 });
    vi.stubEnv('PATH', dir + path.delimiter + process.env['PATH']);
    try {
      const cancelled = new AbortController();
      const first = binaries.ensure(env, cancelled.signal);
      const second = binaries.ensure(env, call().signal);
      setImmediate(() => cancelled.abort());
      await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(await second).toBe('ffmpeg');
      expect(await binaries.ensure(env, call().signal)).toBe('ffmpeg');
      expect(await readFile(executable + '.log', 'utf8')).toBe('probe\n');
    } finally {
      binaries.dispose();
      vi.unstubAllEnvs();
    }
  });

  it('rejects a failed encoder even if the output file contains bytes', async () => {
    const binaries = new Ffmpeg();
    vi.spyOn(binaries, 'ensure').mockResolvedValue(process.execPath);
    const recorder = new VideoRecorder(dir, binaries);
    await navigate(session);
    await writeFile(path.join(dir, 'video.webm'), 'partial');
    await recorder.arm(session);
    await expect(recorder.stop()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('could not be finalized') });
  });

  it.skipIf(process.platform === 'win32')('feeds repeat frames before stop() while idle and gates idle ticks under stdin backpressure', async () => {
    const binaries = new Ffmpeg();
    const fake = path.join(dir, 'fake-ffmpeg.mjs');
    await writeFile(fake, `#!/usr/bin/env node
import { renameSync, writeFileSync } from 'node:fs';
const out = process.argv.at(-1);
writeFileSync(out + '.pid', String(process.pid));
let total = 0;
process.stdin.on('data', (chunk) => {
  total += chunk.length;
  // A rename replaces the count in one step, so a concurrent read never sees the file emptied by a rewrite.
  writeFileSync(out + '.tmp', String(total));
  renameSync(out + '.tmp', out + '.bytes');
});
process.stdin.on('end', () => {
  writeFileSync(out, 'webm-data');
  process.exit(0);
});
`, { mode: 0o755 });
    const frame = 100_000;
    const data = Buffer.alloc(frame, 7).toString('base64');
    const received = async (output: string) => Number(await readFile(output + '.bytes', 'utf8').catch(() => '0'));
    const until = async (output: string, bytes: number) => {
      const deadline = Date.now() + 10_000;
      while (await received(output) < bytes) {
        if (Date.now() > deadline) throw new Error(`${output} got ${String(await received(output))} bytes, expected ${String(bytes)}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const stalledDir = await mkdtemp(path.join(tmpdir(), 'e2e-video-stall-'));
    const recorder = new VideoRecorder(dir, binaries, { size: { width: 640, height: 480 } });
    const stalled = new VideoRecorder(stalledDir, binaries, { size: { width: 640, height: 480 } });
    const spies: { mockRestore(): void }[] = [];
    try {
      spies.push(vi.spyOn(binaries, 'ensure').mockResolvedValue(fake));
      spies.push(vi.spyOn(session, 'send').mockImplementation(((method: string) => Promise.resolve(method === 'Page.captureScreenshot' ? { data } : {})) as Session['send']));
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
      const output = path.join(dir, 'video.webm');
      await recorder.arm(session);
      await until(output, frame);
      vi.advanceTimersByTime(1_000);
      await until(output, 25 * frame);
      expect(await received(output)).toBe(25 * frame);
      expect(await recorder.stop()).toHaveLength(1);

      const stalledOutput = path.join(stalledDir, 'video.webm');
      await stalled.arm(session);
      await until(stalledOutput, frame);
      const pid = Number(await readFile(stalledOutput + '.pid', 'utf8'));
      process.kill(pid, 'SIGSTOP');
      try {
        vi.advanceTimersByTime(1_000);
        await new Promise((resolve) => setImmediate(resolve));
        vi.advanceTimersByTime(1_000);
      } finally {
        process.kill(pid, 'SIGCONT');
      }
      await until(stalledOutput, 25 * frame);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(await received(stalledOutput)).toBe(25 * frame);
    } finally {
      vi.useRealTimers();
      await recorder.abandon();
      await stalled.abandon();
      for (const spy of spies) spy.mockRestore();
      await rm(stalledDir, { recursive: true, force: true });
    }
  });

  it('sends upload bytes to a connected browser without exposing the local path', async () => {
    const { worker } = await startWorker({ app: { url: app.origin }, connect: { cdpEndpoint: () => chrome.endpoint } });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      const tab = await testPage(surface);
      await tab.setContent('<input id="file" type="file">');
      const file = path.join(dir, 'sample.txt');
      await writeFile(file, 'uploaded');
      const [input] = await surface.locate(selectorNode('#file'), call());
      using send = vi.spyOn(surface.target(undefined).page.session, 'send');
      await surface.perform(input!.ref, { kind: 'setInputFiles', paths: [file] }, call());
      expect(send.mock.calls.some(([method]) => method === 'DOM.setFileInputFiles')).toBe(false);
      expect(await tab.evaluate("document.getElementById('file').files[0].text()")).toBe('uploaded');
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('uploads through the directory a sandboxed browser shares and empties it even when the context does not close', async () => {
    const shared = await mkdtemp(path.join(dir, 'shared-'));
    const browser = await launch.launchChromium({ headed: false, chromiumSandbox: false, timeoutMs: 20_000 });
    using start = vi.spyOn(launch, 'launchChromium').mockResolvedValueOnce({ ...browser, downloadRoot: shared });
    const { worker } = await startWorker({ app: { url: app.origin } });
    expect(start).toHaveBeenCalledOnce();
    try {
      const opened = await openHandle(worker);
      const surface = chromiumOf(opened.handle);
      const tab = await testPage(surface);
      await tab.setContent('<input id="files" type="file" multiple><input id="folder" type="file" webkitdirectory>');
      const source = await mkdtemp(path.join(dir, 'source-'));
      for (const name of ['a', 'b']) {
        await mkdir(path.join(source, name));
        await writeFile(path.join(source, name, 'same.txt'), name);
      }
      const posix = process.platform !== 'win32';
      if (posix) {
        await symlink(path.join(source, 'b', 'same.txt'), path.join(source, 'a', 'linked.txt'));
        await symlink(path.join(source, 'b'), path.join(source, 'a', 'linked-dir'));
      }
      using send = vi.spyOn(surface.target(undefined).page.session, 'send');
      const upload = async (selector: string, paths: string[]) => {
        const [input] = await surface.locate(selectorNode(selector), call());
        await surface.perform(input!.ref, { kind: 'setInputFiles', paths }, call());
        return tab.evaluate<string[][]>(`Promise.all([...document.querySelector('${selector}').files].map(async (file) => [file.webkitRelativePath || file.name, await file.text()])).then((files) => files.sort())`);
      };
      expect(await upload('#files', ['a', 'b'].map((name) => path.join(source, name, 'same.txt')))).toEqual([['same.txt', 'a'], ['same.txt', 'b']]);
      expect(await upload('#folder', [path.join(source, 'a')])).toEqual(posix ? [['a/linked.txt', 'b'], ['a/same.txt', 'a']] : [['a/same.txt', 'a']]);
      const sent = send.mock.calls.flatMap(([method, params]) => (method === 'DOM.setFileInputFiles' ? (params as { files: string[] }).files : []));
      expect(sent).toHaveLength(3);
      expect(sent.filter((file) => !file.startsWith(`${shared}${path.sep}`))).toEqual([]);

      expect(await readdir(shared)).toHaveLength(2);
      const original = browser.connection.send.bind(browser.connection);
      using commands = vi.spyOn(browser.connection, 'send').mockImplementation((method, params, sessionId) => (
        method === 'Target.disposeBrowserContext' ? Promise.reject(new Error('the context is stuck')) : original(method, params, sessionId)
      ));
      await opened.close();
      expect(commands).toHaveBeenCalledWith('Target.disposeBrowserContext', expect.anything(), '');
      expect(await readdir(shared)).toEqual([]);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it.each<[string, 'firefox' | 'webkit', Partial<WebOptions>, string]>([
    ['touch emulation', 'firefox', { touchscreen: true }, 'the connected browser is Firefox'],
    ['a time zone', 'webkit', { timezoneId: 'Europe/Berlin' }, 'the connected browser is WebKit'],
    ['a permission it lacks', 'firefox', { app: { url: 'http://127.0.0.1', permissions: { camera: 'grant', midi: 'grant' } } }, 'the connected browser is Firefox, which cannot grant app.permissions midi;'],
  ])('refuses %s once the connected browser turns out to be %s', async (_option, browser, options, message) => {
    using connect = vi.spyOn(launch, 'connectChromium').mockResolvedValue({ ...fakeChromium('default'), browser });
    const { worker } = await startWorker({ app: { url: app.origin }, connect: { cdpEndpoint: () => 'ws://127.0.0.1:1' }, ...options });
    try {
      await expect(openHandle(worker)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', category: 'configuration', message: expect.stringContaining(message) });
      expect(connect).toHaveBeenCalledOnce();
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('routes and observes dedicated worker fetches with the configured headers', async () => {
    const { worker } = await startWorker({ app: { url: app.origin, headers: { 'X-Gate': 'open' } } });
    try {
      const surface = chromiumOf((await openHandle(worker)).handle);
      const tab = await testPage(surface);
      await tab.goto(app.origin);
      await tab.evaluate(() => { document.cookie = 'worker=ready'; });
      await surface.route('/worker-data', (route) => route.fulfill({ body: 'routed' }), call());
      const [request, response, upstream, result] = await Promise.all([
        surface.network().waitForRequest('/worker-data', undefined, call()),
        surface.network().waitForResponse('/worker-data', undefined, call()),
        surface.network().waitForResponse('/echo', undefined, call()),
        tab.evaluate(() => new Promise((resolve, reject) => {
          const child = new Worker('/dedicated.js');
          Object.assign(window, { child });
          child.addEventListener('message', (event) => resolve(event.data), { once: true });
          child.addEventListener('error', (event) => reject(new Error(event.message)), { once: true });
        })),
      ]);
      expect(request.url).toBe(resolveUrl('/worker-data'));
      expect(request.headers['cookie']).toContain('worker=ready');
      expect(await response.text()).toBe('routed');
      expect(await upstream.json()).toMatchObject({ headers: { 'x-gate': 'open' } });
      expect(result).toEqual(['routed', 'open']);
      await surface.unrouteAll();
      await surface.network().setOffline(true);
      expect(await tab.evaluate(`new Promise(resolve => {
        child.onmessage = event => resolve(event.data);
        child.postMessage('check');
      })`)).toBe('offline');
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('gives a service worker in another renderer the configured user agent, locale and time zone', async () => {
    const { worker } = await startWorker({ userAgent: 'Dispatch/23', locale: 'de-DE', timezoneId: 'Pacific/Chatham', app: { url: app.origin } });
    try {
      const tab = await testPage((await openHandle(worker)).handle);
      await tab.goto(resolveUrl('/isolated'));
      expect(await tab.evaluate(() => crossOriginIsolated)).toBe(true);
      expect(await tab.evaluate(async () => {
        const container = navigator.serviceWorker;
        await container.register('/identity.js');
        const { active } = await container.ready;
        return new Promise((resolve) => {
          container.addEventListener('message', (event) => resolve(event.data), { once: true });
          active?.postMessage('identify', []);
        });
      })).toEqual(['de-DE', 'Dispatch/23', 'de-DE', 'Pacific/Chatham']);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('records service-worker console output from the first script instruction', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const { handle, events } = await openHandle(worker);
      const tab = await testPage(handle);
      await tab.goto(app.origin);
      await tab.evaluate(async () => { await navigator.serviceWorker.register('/worker.js'); });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'console', text: 'worker started' })));
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('keeps a page fetching through its service worker after an update restarts the old version', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const tab = await testPage((await openHandle(worker)).handle);
      await tab.goto(app.origin);
      await tab.evaluate(async () => {
        await navigator.serviceWorker.register('/versioned.js');
        await navigator.serviceWorker.ready;
      });
      await tab.goto(app.origin);
      const fetched = tab.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        await registration!.update();
        const next = (registration!.installing ?? registration!.waiting)!;
        if (next.state !== 'installed') {
          await new Promise<void>((resolve) => next.addEventListener('statechange', () => { if (next.state === 'installed') resolve(); }));
        }
        const activated = new Promise<void>((resolve) => next.addEventListener('statechange', () => { if (next.state === 'activated') resolve(); }));
        next.postMessage('skip', []);
        const during = await fetch('/version').then((response) => response.text(), (error: unknown) => String(error));
        await activated;
        return [during, await (await fetch('/version')).text()];
      });
      const [during, after] = await withTimeout(fetched, 10_000, () => new Error('the fetch never settled'));
      expect(during).toMatch(/^(v\d+|TypeError: Failed to fetch)$/);
      expect(after).toMatch(/^v\d+$/);
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it('starts a shared worker that no handle sets up', async () => {
    const { worker } = await startWorker({ app: { url: app.origin } });
    try {
      const tab = await testPage((await openHandle(worker)).handle);
      await tab.goto(app.origin);
      expect(await tab.evaluate(() => new Promise((resolve) => {
        const { port } = new SharedWorker('/shared.js');
        port.addEventListener('message', (event) => resolve(event.data), { once: true });
        port.start();
        setTimeout(() => resolve('paused'), 3_000);
      }))).toBe('synced');
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  });

  it("leaves the resume of another connection's target to that connection", async () => {
    const owner = await launch.connectChromium({ endpoint: chrome.endpoint }, call());
    const foreign = await launch.connectChromium({ endpoint: chrome.endpoint }, call());
    try {
      const { root: ownerRoot } = owner.connection;
      const { browserContextId } = await ownerRoot.send('Target.createBrowserContext', { disposeOnDetach: true });
      let tab: Session | undefined;
      const worker = new Promise<Session>((resolve) => ownerRoot.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
        const attached = owner.connection.session(sessionId);
        if (targetInfo.type === 'shared_worker') resolve(attached);
        else if (targetInfo.browserContextId === browserContextId) tab ??= attached;
        if (targetInfo.type !== 'shared_worker') void attached.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
      }));
      await ownerRoot.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await TargetRouter.of(foreign.connection).enable();
      await ownerRoot.send('Target.createTarget', { url: 'about:blank', browserContextId });
      await vi.waitFor(() => expect(tab).toBeDefined());
      await tab!.send('Page.enable');
      await navigate(tab!);
      await evaluate(`window.reply = new Promise(resolve => {
        const { port } = new SharedWorker('/shared.js');
        port.addEventListener('message', event => resolve(event.data), { once: true });
        port.start();
      }); true`, tab);
      const held = await worker;
      expect(await evaluate("Promise.race([reply, new Promise(resolve => setTimeout(() => resolve('held'), 1000))])", tab)).toBe('held');
      await held.send('Runtime.runIfWaitingForDebugger');
      expect(await evaluate('reply', tab)).toBe('synced');
    } finally {
      await Promise.all([owner.close(), foreign.close()]);
    }
  });

  it('claims the storage seed page while the browser is auto-attaching to new targets', async () => {
    const browser = await launch.connectChromium({ endpoint: chrome.endpoint }, call());
    const router = TargetRouter.of(browser.connection);
    const restored = await context();
    try {
      await router.enable();
      await importStorageState(browser.connection, restored, {
        cookies: [], origins: [{ origin: app.origin, localStorage: [{ name: 'token', value: 'saved' }] }],
      }, router);
      await expect(importStorageState(browser.connection, restored, {
        cookies: [], origins: [{ origin: 'invalid-private-value', localStorage: [] }],
      }, router)).rejects.toMatchObject({ code: 'SESSION_INVALID', message: 'the browser rejected the saved storage state' });
    } finally {
      await browser.close();
    }
    const tab = await page(restored);
    await navigate(tab.session);
    expect(await evaluate("localStorage.getItem('token')", tab.session)).toBe('saved');
  });

  it.each([true, false])('saves files and reports independent copies with provider=%s', async (remote) => {
    const events: EngineEvent[] = [];
    const read = vi.fn(async (file: string, _signal: AbortSignal, _name: string) => readFile(file));
    const downloads = new CdpDownloadManager(connection, contextId, {
      dir, emit: (event) => events.push(event), ownsFrame: (frame) => frame === targetId,
      ...(remote ? { downloads: { dir, read, provider: 'fixture' } } : {}),
    });
    await navigate(session);
    const files = await downloads.collectDownloads(async () => {
      await evaluate("const link = document.createElement('a'); link.href='/download'; link.click()");
    }, 1, 'context.waitForDownload', call());
    expect(files[0]?.suggestedFilename).toBe('my file.txt');
    expect(path.basename(files[0]!.path)).toBe('1-my_file.txt');
    expect(await readFile(files[0]!.path, 'utf8')).toBe('contents');
    await rm(files[0]!.path);
    expect(await files[0]!.text()).toBe('contents');
    expect(events).toMatchObject([{ type: 'download', suggestedFilename: 'my file.txt' }]);
    const providerCall = [expect.stringContaining(dir), expect.any(AbortSignal), 'my file.txt'];
    expect(read.mock.calls).toEqual(remote ? [providerCall] : []);
  });

  it('reports trigger failures and deadlines while collecting local downloads', async () => {
    const downloads = new CdpDownloadManager(connection, contextId, {
      dir, emit: () => {}, ownsFrame: (frame) => frame === targetId,
    });
    const failure = new Error('trigger');
    await expect(downloads.collectDownloads(async () => { throw failure; }, 1, 'context.waitForDownload', call())).rejects.toBe(failure);
    await expect(downloads.collectDownloads(async () => {}, 2, 'context.waitForDownloads', call(50))).rejects.toThrow('0 of 2 downloads');
  });

  it('gives concurrent waits distinct downloads from the same tab', async () => {
    const downloads = new CdpDownloadManager(connection, contextId, {
      dir, emit: () => {}, ownsFrame: (id) => id === targetId,
    });
    await navigate(session);
    let waiting = 0;
    const trigger = async () => {
      if (++waiting !== 2) return;
      await session.send('Runtime.evaluate', {
        expression: `for (const name of ['one.txt', 'two.txt']) {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([name]));
          a.download = name;
          a.click();
        }`, userGesture: true,
      });
    };
    const wait = () => downloads.collectDownloads(trigger, 1, 'context.waitForDownload', call());
    const files = (await Promise.all([wait(), wait()])).flat();
    expect((await Promise.all(files.map((file) => file.text()))).toSorted()).toEqual(['one.txt', 'two.txt']);
  });

  it('collects multiple files from different tabs in start order and ignores sibling contexts', async () => {
    const second = await page(contextId);
    const siblingId = await context();
    const sibling = await page(siblingId);
    const owned = new Set([targetId, second.targetId]);
    const downloads = new CdpDownloadManager(connection, contextId, {
      dir, emit: () => {}, ownsFrame: (id) => owned.has(id),
    });
    const begin = async (tab: Session, name: string) => {
      await Promise.all([
        root.once('Browser.downloadWillBegin', (event) => event.suggestedFilename === name),
        tab.send('Runtime.evaluate', {
          expression: `const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([${JSON.stringify(name)}]));
            a.download = ${JSON.stringify(name)}; a.click()`, userGesture: true,
        }),
      ]);
    };
    await Promise.all([navigate(session), navigate(second.session), navigate(sibling.session)]);
    const foreign = new CdpDownloadManager(connection, siblingId, {
      dir, emit: () => {}, ownsFrame: (id) => id === sibling.targetId,
    });
    await foreign.configure();
    const batch = await downloads.collectDownloads(async () => {
      await begin(sibling.session, 'unrelated.txt');
      await begin(second.session, 'first.txt');
      await begin(session, 'last.txt');
    }, 2, 'context.waitForDownloads', call(), { count: 2 });
    expect(await Promise.all(batch.map((file) => file.text()))).toEqual(['first.txt', 'last.txt']);
  });

  it('cancels unfinished downloads on timeout and ignores work after cancellation', async () => {
    const emit = vi.fn();
    const downloads = new CdpDownloadManager(connection, contextId, { dir, emit, ownsFrame: (id) => id === targetId });
    await navigate(session);
    await downloads.configure();
    const canceled = vi.fn();
    const off = root.on('Browser.downloadProgress', ({ state }) => { if (state === 'canceled') canceled(); });
    await expect(downloads.collectDownloads(async () => {
      await evaluate("const a = document.createElement('a'); a.href='/pending'; a.click()");
    }, 1, 'context.waitForDownload', call(500))).rejects.toThrow('did not finish');
    await vi.waitFor(() => expect(canceled).toHaveBeenCalled());
    off();
    const trigger = vi.fn(async () => {});
    await expect(downloads.collectDownloads(trigger, 1, 'context.waitForDownload', { ...call(), signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ code: 'CANCELLED' });
    expect(trigger).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('aborts only the signal exposed inside the timed-out download trigger, never unrelated concurrent actions', async () => {
    let triggerSignal: AbortSignal | undefined;
    expect(downloadCancelSignal()).toBeUndefined();
    const downloads = new CdpDownloadManager(connection, contextId, {
      dir,
      emit: vi.fn(),
      ownsFrame: (id) => id === targetId,
    });
    await downloads.configure();
    let triggerStarted = (): void => undefined;
    const started = new Promise<void>((resolve) => {
      triggerStarted = resolve;
    });
    const unrelated = started.then(() => downloadCancelSignal());
    await expect(downloads.collectDownloads(async () => {
      triggerSignal = downloadCancelSignal();
      triggerStarted();
      await new Promise<void>((resolve) => {
        triggerSignal?.addEventListener('abort', () => resolve(), { once: true });
      });
    }, 1, 'context.waitForDownload', call(100))).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(triggerSignal?.aborted).toBe(true);
    expect(await unrelated).toBeUndefined();
    expect(downloadCancelSignal()).toBeUndefined();
  });

  it('does not treat an already-classified TestError as a raw navigation race', () => {
    expect(isNavigationRaceError(new TestError('EVALUATE_FAILED', 'evaluate failed: Execution context was destroyed'))).toBe(false);
    expect(isNavigationRaceError(new Error('Execution context was destroyed'))).toBe(true);
  });

  it('attributes early logs and page errors, filters favicon failures and tracks app navigation', async () => {
    const tracker = new CdpPageLogTracker();
    tracker.hold(targetId);
    const events: EngineEvent[] = [];
    const off = installCdpAppLog(session, targetId, (event) => events.push(event), tracker, {
      browser: 'chromium', ownNavigation: () => false, testPage: () => targetId,
    }, new CdpNetworkTrace({ traced: false }));
    await Promise.all([session.send('Runtime.enable'), session.send('Network.enable')]);
    await navigate(session);
    await evaluate("console.warn('hello'); setTimeout(()=>{throw new Error('boom')},0); Promise.all([fetch('/bad'),fetch('/favicon.ico')]).then(()=>true)");
    expect(events.some((event) => event.type === 'console')).toBe(false);
    tracker.assign(targetId, { id: 'one', first: true });
    await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'console', level: 'warning', text: 'hello', screenId: 'one', firstScreen: true }),
      expect.objectContaining({ type: 'pageError', screenId: 'one', error: expect.objectContaining({ message: 'boom' }) }),
      expect.objectContaining({ type: 'network', status: 404, method: 'GET', url: resolveUrl('/bad') }),
      { type: 'navigation', line: `navigated to ${app.origin}/` },
    ])));
    expect(events.filter((event) => event.type === 'network')).toHaveLength(1);
    tracker.markForeign(targetId);
    await evaluate("console.log('foreign')");
    expect(JSON.stringify(events)).not.toContain('foreign');
    off();
  });

  it('ignores console messages and errors replayed by Runtime on reattach', async () => {
    const tracker = new CdpPageLogTracker();
    const events: EngineEvent[] = [];
    const enableLog = async (tab: Session) => {
      installCdpAppLog(tab, targetId, (event) => events.push(event), tracker, {
        browser: 'chromium', ownNavigation: () => false, testPage: () => targetId,
      });
      await tab.send('Runtime.enable');
    };
    await enableLog(session);
    await evaluate("console.log('before'); setTimeout(() => { throw new Error('once') }); true");
    await vi.waitFor(() => expect(events).toHaveLength(2));
    await root.send('Target.detachFromTarget', { sessionId: session.sessionId });
    const { sessionId } = await root.send('Target.attachToTarget', { targetId, flatten: true });
    const reattached = connection.session(sessionId);
    await enableLog(reattached);
    await evaluate("console.log('after')", reattached);
    expect(events).toMatchObject([
      { type: 'console', text: 'before' }, { type: 'pageError', error: { message: 'once' } }, { type: 'console', text: 'after' },
    ]);
  });

  it('requires a dedicated default context and validates the previous target and all frame hooks on reconnect', async () => {
    const endpoint = () => chrome.endpoint;
    await expect(attachPersistentChromium(endpoint, call())).rejects.toThrow('only its dedicated default context');
    await root.send('Target.disposeBrowserContext', { browserContextId: contexts.pop()! });
    const binding = await attachPersistentChromium(endpoint, call());
    await binding.browser.close();
    const tab = await page();
    await navigate(tab.session);
    const engineWorlds = new Map<Session, number[]>();
    const inEngineWorld = async (expression: string, tabSession: Session, world = 0): Promise<unknown> => {
      const { result, exceptionDetails } = await tabSession.send('Runtime.evaluate', { expression, contextId: engineWorlds.get(tabSession)![world]!, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    const makeEngineWorlds = async (tabSession: Session): Promise<void> => {
      const { frameTree } = await tabSession.send('Page.getFrameTree');
      const frameIds = [frameTree, ...frameTree.childFrames ?? []].map(({ frame }) => frame.id);
      const made = await Promise.all(frameIds.map((frameId) => tabSession.send('Page.createIsolatedWorld', { frameId, worldName: WORLD_NAME })));
      engineWorlds.set(tabSession, made.map(({ executionContextId }) => executionContextId));
    };
    const track = `globalThis[Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)})] = true`;
    await evaluate(`${track}; document.body.append(document.createElement('iframe')); true`, tab.session);
    const identity = { contextId: binding.contextId, target: { targetId: tab.targetId, browserContextId: binding.contextId } };
    await expect(attachPersistentChromium(endpoint, call(), identity)).rejects.toThrow('closed shadow root tracking is unavailable');
    await makeEngineWorlds(tab.session);
    await inEngineWorld(track, tab.session);
    await expect(attachPersistentChromium(endpoint, call(), identity)).rejects.toThrow('closed shadow root tracking is unavailable');
    await inEngineWorld(track, tab.session, 1);
    const frame = await otherFrame(tab.session);
    await expect(attachPersistentChromium(endpoint, call(), identity)).rejects.toThrow('closed shadow root tracking is unavailable');
    await makeEngineWorlds(frame);
    await inEngineWorld(track, frame);
    const background = await page();
    const both = { ...identity, otherTargetIds: [background.targetId] };
    await expect(attachPersistentChromium(endpoint, call(), both)).rejects.toThrow('closed shadow root tracking is unavailable');
    await makeEngineWorlds(background.session);
    await inEngineWorld(track, background.session);
    const registry = JSON.stringify(REGISTRY_KEY);
    for (const source of [tab.session, background.session, frame]) {
      await inEngineWorld(`document.body[Symbol.for('e2e.observation.ref')] = 'n1';
        globalThis[Symbol.for(${registry})] = new Map([['n1', new WeakRef(document.body)]]); true`, source);
    }
    const recovered = await attachPersistentChromium(endpoint, call(), both);
    expect(recovered.identity).toEqual(identity);
    for (const source of [tab.session, background.session, frame]) {
      expect(await inEngineWorld(`[globalThis[Symbol.for(${registry})].size, Symbol.for('e2e.observation.ref') in document.body]`, source)).toEqual([0, false]);
    }
    await recovered.browser.close();
    await root.send('Target.closeTarget', { targetId: background.targetId });
    await root.send('Target.closeTarget', { targetId: tab.targetId });
    await vi.waitFor(async () => {
      const { targetInfos } = await root.send('Target.getTargets');
      expect(targetInfos.map((info) => info.targetId)).not.toContain(tab.targetId);
    });
    await expect(attachPersistentChromium(endpoint, call(), identity)).rejects.toThrow('original page no longer exists');
    await expect(attachPersistentChromium(endpoint, call(), { contextId: 'different' })).rejects.toThrow('different browser');
    await expect(attachPersistentChromium(endpoint, { ...call(), signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
