import { describe, expect, it, vi } from 'vitest';
import { flatten } from '../helpers/dom-page.ts';
import { web } from '../../src/index.ts';
import { decodePng } from '../helpers/png.ts';
import { chromiumOf, testPage, call, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

function interceptDocumentReads(handle: AnySurface, wait: () => Promise<void> | undefined): void {
  const { connection } = chromiumOf(handle).target(undefined).page;
  const send = connection.send.bind(connection);
  vi.spyOn(connection, 'send').mockImplementation(async (method, params, session) => {
    const response = await send(method, params, session);
    if (method === 'Runtime.callFunctionOn' && typeof params === 'object' && params !== null && (params as { returnByValue?: unknown }).returnByValue === false) await wait();
    return response;
  });
}

describe('pixel fallback after a stalled semantic reader', () => {
  it('reserves capture time and takes fresh pixels', async () => {
    const engine = web({ app: { url: 'http://127.0.0.1/' } });
    let worker: AnyWorker | undefined;
    let opened: OpenedHandle | undefined;
    let handle: AnySurface;
    const operation = call({ timeoutMs: 2_000, origin: 'agent' });
    try {
      ({ worker } = await startWorker(engine));
      opened = await openHandle(worker);
      handle = opened.handle;
      await handle.navigate({ url: 'about:blank' }, operation);
      const page = await testPage(handle);
      await page.setContent('<style>input{position:absolute;left:20px;top:20px;width:100px;height:30px;border:0;padding:0;background:red}</style><input data-testid="password" type="password" value="private-value">');
      let stalled = false;
      interceptDocumentReads(handle, () => stalled ? new Promise(() => undefined) : undefined);
      const old = await handle.observe({}, operation);
      const [password] = await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'password', exact: true } } }, operation);
      expect(password).toBeDefined();
      await page.evaluate(() => { setTimeout(() => { document.body.style.background = 'blue'; }, 1_000); });
      stalled = true;
      try {
        const started = Date.now();
        const fallback = await handle.observe({ pixels: true, pixelFallback: true }, operation);
        expect(Date.now() - started).toBeGreaterThan(1_250);
        expect(Date.now() - started).toBeLessThan(operation.timeoutMs);
        expect(fallback.treeUnavailable).toBe(true);
        expect(fallback.root).toEqual({ ref: { id: old.root.ref.id, revision: '' } });
        const image = decodePng(fallback.pixels!.data);
        expect(image.pixelAt(100, 45)).toEqual([255, 0, 0, 255]);
        expect(image.pixelAt(200, 100)).toEqual([0, 0, 255, 255]);
        await expect(handle.perform(password!.ref, { kind: 'tap' }, operation)).rejects.toMatchObject({ code: 'NODE_STALE' });
      } finally {
        stalled = false;
      }
    } finally {
      await opened?.close();
      await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });

  it('keeps abandoned reader IDs distinct from new nodes, frames, and located refs', async () => {
    const engine = web({ app: { url: 'http://127.0.0.1/' } });
    let worker: AnyWorker | undefined;
    let opened: OpenedHandle | undefined;
    let handle: AnySurface;
    const operation = call({ timeoutMs: 5_000, origin: 'agent' });
    try {
      ({ worker } = await startWorker(engine));
      opened = await openHandle(worker);
      handle = opened.handle;
      await handle.navigate({ url: 'about:blank' }, operation);
      const page = await testPage(handle);
      await page.setContent('<button data-testid="a" onclick="document.body.dataset.clicked=\'A\'">Button A</button>');
      let pending: Promise<void> | undefined;
      interceptDocumentReads(handle, () => pending);
      await handle.observe({}, operation);
      await page.evaluate(() => {
        const button = document.createElement('button');
        button.textContent = 'Button B';
        button.addEventListener('click', () => { document.body.dataset.clicked = 'B'; });
        document.body.append(button);
      });
      let release!: () => void;
      pending = new Promise<void>((resolve) => { release = resolve; });
      try {
        const fallback = await handle.observe({ pixelFallback: true }, { ...operation, timeoutMs: 2_000 });
        expect(fallback.treeUnavailable).toBe(true);
      } finally {
        release();
        pending = undefined;
      }
      const [located] = await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'a', exact: true } } }, operation);
      await page.evaluate(() => {
        const button = document.createElement('button');
        button.textContent = 'Button C';
        button.addEventListener('click', () => { document.body.dataset.clicked = 'C'; });
        document.body.prepend(button);
        const frame = document.createElement('iframe');
        frame.srcdoc = '<button onclick="document.body.dataset.clicked=\'D\'">Button D</button>';
        document.body.append(frame);
      });
      await expect.poll(() => page.evaluate(() => frames[0]!.document.querySelector('button')?.textContent)).toBe('Button D');
      const fresh = await handle.observe({}, operation);
      const observed = flatten(fresh.root);
      const ids = observed.map((node) => node.ref.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(located).toBeDefined();
      expect(ids).not.toContain(located!.ref.id);
      for (const name of ['Button B', 'Button C', 'Button D']) {
        const target = observed.find((node) => node.name === name);
        expect(target, name).toBeDefined();
        await handle.perform(target!.ref, { kind: 'tap' }, operation);
        const clicked = name === 'Button D'
          ? await page.evaluate(() => frames[0]!.document.body.dataset.clicked)
          : await page.evaluate(() => document.body.dataset.clicked);
        expect(clicked).toBe(name.slice(-1));
      }
    } finally {
      await opened?.close();
      await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });
});
