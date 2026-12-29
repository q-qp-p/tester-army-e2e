import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { blobBytes, decodePng } from '../helpers/png.ts';
import { call, openHandle, startWorker, type AnySurface } from '../helpers/harness.ts';

function startHoppingServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://host');
    const hop = Number(url.searchParams.get('n') ?? '0');
    response.writeHead(200, { 'content-type': 'text/html' });
    if (url.pathname === '/still') {
      response.end('<!doctype html><style>body { margin: 0; background: #00f; }</style>');
      return;
    }
    response.end(`<!doctype html><title>Hop ${hop}</title>
      <style>body { margin: 0; background: #fff; } input { position: absolute; left: 20px; top: 20px; width: 120px; height: 40px; border: 0; background: #f00; color: #f00; }</style>
      <input type="password" value="hunter22">
      <script>if (${hop} < 40) setTimeout(() => { location.href = '/hop?n=${hop + 1}'; }, 1);</script>`);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}

const operation = (timeoutMs = 10_000) => call({ timeoutMs });
const viewport = { width: 320, height: 200 };
let server: Server;
let origin: string;

beforeAll(async () => {
  ({ server, origin } = await startHoppingServer());
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function expectShot(surface: AnySurface): Promise<void> {
  const image = decodePng(await blobBytes(surface.artifacts.screenshot({}, operation())));
  expect(image.pixelAt(80, 40)).toEqual([255, 0, 0, 255]);
  expect(image.pixelAt(200, 150)).toEqual([255, 255, 255, 255]);
}

it('captures each screenshot while the page hops between documents', async () => {
  const { worker } = await startWorker({ app: { url: `${origin}/` }, viewport });
  try {
    const { handle } = await openHandle(worker);
    await handle.navigate({ url: `${origin}/hop?n=0` }, operation());
    for (let shot = 0; shot < 10; shot += 1) await expectShot(handle);
  } finally {
    await worker.dispose({ signal: AbortSignal.timeout(10_000) });
  }
});

it('captures the new document when Chromium leaves the capture unanswered across a navigation', async () => {
  const { worker } = await startWorker({ app: { url: `${origin}/still` }, viewport });
  try {
    const { handle } = await openHandle(worker);
    await handle.navigate({ url: `${origin}/still` }, operation());
    const { session } = handle.target(undefined).page;
    const send = session.send.bind(session);
    let held = false;
    vi.spyOn(session, 'send').mockImplementation((method, ...params) => {
      if (method === 'Page.captureScreenshot' && !held) {
        held = true;
        send('Page.navigate', { url: `${origin}/hop?n=40` }).catch(() => undefined);
        return new Promise(() => undefined);
      }
      return send(method, ...params as Parameters<typeof send> extends [unknown, ...infer Rest] ? Rest : never);
    });
    await expectShot(handle);
  } finally {
    vi.restoreAllMocks();
    await worker.dispose({ signal: AbortSignal.timeout(10_000) });
  }
});
