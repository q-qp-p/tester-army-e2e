import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { capturePixels } from '../../src/chromium/capture.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { call, driverOf, openHandle, startWorker, testPage, type AnyWorker, type OpenedHandle } from '../helpers/harness.ts';
import { decodePng } from '../helpers/png.ts';

const operation = call({ timeoutMs: 5_000, origin: 'agent' });
let app: FixtureApp;
let worker: AnyWorker;
let opened: OpenedHandle | undefined;
let release: () => void = () => undefined;

beforeAll(async () => {
  app = await startFixtureApp();
  ({ worker } = await startWorker({ app: { url: app.url }, viewport: { width: 320, height: 200 } }));
});

afterEach(async () => {
  release();
  await opened?.close();
});

afterAll(async () => {
  await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  await app?.close();
});

async function pageWithHeldFrame(attributes = '') {
  opened = await openHandle(worker);
  const { handle } = opened;
  const page = await testPage(handle);
  const held = new Promise<void>((resolve) => { release = resolve; });
  let routed!: () => void;
  const reached = new Promise<void>((resolve) => { routed = resolve; });
  await driverOf(handle).route('**/held.html', async (route) => {
    routed();
    await held;
    await route.abort();
  });
  await page.goto(app.url);
  await page.evaluate((extra) => {
    document.body.insertAdjacentHTML('beforeend', `<iframe ${extra} src="/held.html"></iframe>`);
  }, attributes);
  await reached;
  return { page, handle, cdp: handle.target(undefined).page };
}

describe('a frame whose navigation is held', () => {
  it('leaves the observation whole and its pixels captured', async () => {
    const { handle, cdp } = await pageWithHeldFrame();

    expect((await handle.observe({}, operation)).truncated).toBeUndefined();
    expect(decodePng((await capturePixels(cdp, operation)).pixels.data).width).toBe(320);
  });

  it('captures past a sandboxed frame no script can reach', async () => {
    const { cdp } = await pageWithHeldFrame('sandbox');

    expect(decodePng((await capturePixels(cdp, operation)).pixels.data).width).toBe(320);
  });
});
