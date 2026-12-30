import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineSnapshot, LocatorExpression } from '@e2e-dev/core/engine';
import { flatten } from '../helpers/dom-page.ts';
import { createHandleSession } from '@e2e-dev/core/lib/engine/session';
import type { WebEngine } from '../../src/engine.ts';
import { chromiumOf, driverOf, call, focusOpened, openHandle, startWorker, testPage, type Driver, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const PAGES: Readonly<Record<string, string>> = {
  '/opener': `<!doctype html><title>Opener</title><h1>Opener</h1>
    <button onclick="window.open('/popup', '_blank')">Open window</button>
    <a href="/popup" target="_blank">Open link</a>
    <a href="/popup">Plain link</a>
    <button onclick="const tab = window.open('', '_blank'); tab.document.write('<title>Written</title><p>Code TAB-88421</p>'); tab.document.close();">Write tab</button>
    <button onclick="const tab = window.open('javascript:void(0)', '_blank'); tab.document.write('<title>Scripted</title><p>Code TAB-51907</p>'); tab.document.close();">Write script tab</button>
    <a href="/slow" target="_blank">Open slow</a>
    <a href="/hang" target="_blank">Open hang</a>
    <a href="/no-content" target="_blank">Open nothing</a>
    <a href="mailto:help@example.com" target="_blank">Email us</a>
    <a href="/export" target="_blank">Export</a>
    <button onclick="const tab = window.open('/popup', '_blank'); setTimeout(() => tab.close(), 400);">Open briefly</button>`,
  '/popup': `<!doctype html><title>Popup</title><h1>Popup</h1>
    <button onclick="window.close()">Close me</button>
    <button onclick="window.open('/nested', '_blank')">Open nested</button>
    <button onclick="window.open('/slow', '_blank'); window.close();">Hand off</button>`,
  '/nested': '<!doctype html><title>Nested</title><h1>Nested</h1><button onclick="window.close()">Close nested</button>',
  '/slow': '<!doctype html><title>Slow</title><h1>Slow</h1>',
};

const HEADING: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } };

const shown = () => call({ timeoutMs: 30_000 });

describe('tabs', () => {
  let server: Server;
  let url: string;
  let projectRoot: string;
  let engine: WebEngine;
  let worker: AnyWorker;
  const hanging = new Set<ServerResponse>();
  const loading = new Set<ServerResponse>();

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/hang') {
        hanging.add(response);
        return;
      }
      if (request.url === '/no-content') {
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.url === '/export') {
        response.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="export.csv"' });
        response.end('a,b\n');
        return;
      }
      const page = PAGES[request.url ?? ''];
      if (request.url === '/slow') {
        loading.add(response);
        response.once('close', () => loading.delete(response));
        return;
      }
      response.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html' });
      response.end(page ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-tabs-'));
    ({ engine, worker } = await startWorker({ app: { url: `${url}/` } }, { projectRoot }));
  });

  afterAll(async () => {
    for (const response of [...hanging, ...loading]) response.destroy();
    await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(projectRoot, { recursive: true, force: true });
  });

  async function withAttempt(body: (handle: AnySurface, browser: Driver) => Promise<void>): Promise<void> {
    const opened = await openHandle(worker);
    try {
      await opened.handle.navigate({ url: `${url}/opener` }, shown());
      await body(opened.handle, driverOf(opened.handle, [], { action: 30_000, test: 30_000 }));
    } finally {
      await opened.close();
    }
  }

  async function finishLoadingTab(whileLoading: () => Promise<void>): Promise<void> {
    await expect.poll(() => loading.size, { timeout: 10_000 }).toBe(1);
    for (const response of loading) {
      try {
        await whileLoading();
      } finally {
        loading.delete(response);
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(PAGES['/slow']);
      }
    }
  }

  const observe = (handle: AnySurface): Promise<EngineSnapshot> => handle.observe({}, shown());

  async function tap(handle: AnySurface, name: string): Promise<void> {
    const node = flatten((await observe(handle)).root).find((candidate) => candidate.name === name);
    if (node === undefined) throw new Error(`no node named ${name} on the screen`);
    await handle.perform(node.ref, { kind: 'tap' }, shown());
  }

  async function tabsOf(handle: AnySurface): Promise<{ count: number; focused: number }> {
    const { screens, activeId } = await handle.screens.list(shown());
    return { count: screens.length, focused: screens.findIndex((screen) => screen.id === activeId) };
  }

  async function idAt(handle: AnySurface, index: number): Promise<string> {
    const screen = (await handle.screens.list(shown())).screens[index];
    if (screen === undefined) throw new Error(`no tab ${String(index)} is open`);
    return screen.id;
  }

  const focus = async (handle: AnySurface, index: number): Promise<void> => handle.screens.focus({ id: await idAt(handle, index) }, shown());

  async function screenAt(handle: AnySurface, suffix: string): Promise<EngineSnapshot> {
    let snapshot: EngineSnapshot | undefined;
    await expect.poll(async () => {
      snapshot = await observe(handle);
      return snapshot.location ?? '';
    }, { timeout: 10_000 }).toMatch(new RegExp(`${suffix}$`));
    return snapshot!;
  }

  async function withTabs(handle: AnySurface, count: number): Promise<void> {
    await expect.poll(async () => (await tabsOf(handle)).count, { timeout: 10_000 }).toBe(count);
  }

  it('a tab the app opens stays in the background until it is focused, and its close shows its opener', async () => {
    await withAttempt(async (handle) => {
      await tap(handle, 'Open window');
      await withTabs(handle, 2);
      expect((await observe(handle)).location).toBe(`${url}/opener`);
      expect(await tabsOf(handle)).toEqual({ count: 2, focused: 0 });
      await focus(handle, 1);
      await screenAt(handle, '/popup');
      expect(await tabsOf(handle)).toEqual({ count: 2, focused: 1 });
      await tap(handle, 'Close me');
      await screenAt(handle, '/opener');
      expect(await tabsOf(handle)).toEqual({ count: 1, focused: 0 });
    });
  });

  it('a call after a tap that opens a slow tab runs on the opener at once', async () => {
    await withAttempt(async (handle) => {
      await tap(handle, 'Open slow');
      await finishLoadingTab(async () => {
        const started = Date.now();
        expect((await observe(handle)).location).toBe(`${url}/opener`);
        expect(Date.now() - started).toBeLessThan(1_000);
      });
      await withTabs(handle, 2);
      expect(await tabsOf(handle)).toEqual({ count: 2, focused: 0 });
    });
  });

  it('keeps the opener usable while a popup is waiting for its first response', async () => {
    await withAttempt(async (handle, browser) => {
      await tap(handle, 'Open hang');
      await expect.poll(() => hanging.size).toBe(1);
      expect(await tabsOf(handle)).toEqual({ count: 1, focused: 0 });
      expect(await browser.shown.url()).toBe(`${url}/opener`);
    });
  });

  it('reads the loading title of a tab waiting for a slow server at once', async () => {
    await withAttempt(async (handle) => {
      const waiting = hanging.size;
      await (await testPage(handle)).evaluate(() => { location.href = '/hang'; });
      await expect.poll(() => hanging.size).toBe(waiting + 1);
      expect(await handle.screens.title(call({ timeoutMs: 5_000 }))).toBe(`Loading ${url}/hang`);
    });
  });

  it('a tab whose opener closed itself before the tab loaded joins the tabs', async () => {
    await withAttempt(async (handle, browser) => {
      await tap(handle, 'Open window');
      await withTabs(handle, 2);
      await focus(handle, 1);
      await tap(handle, 'Hand off');
      await finishLoadingTab(async () => {
        await expect.poll(async () => (await tabsOf(handle)).count, { timeout: 10_000 }).toBe(1);
      });
      await expect.poll(async () => (await handle.screens.list(shown())).screens.map(({ location }) => location), { timeout: 10_000 }).toEqual([`${url}/opener`, `${url}/slow`]);
      await focus(handle, 1);
      expect(await browser.shown.url()).toBe(`${url}/slow`);
      await handle.screens.close({ id: await idAt(handle, 1) }, shown());
      expect(await browser.shown.url()).toBe(`${url}/opener`);
    });
  });

  it('a tab that never gets a document never joins the tabs', async () => {
    await withAttempt(async (handle) => {
      for (const link of ['Open nothing', 'Email us', 'Export']) {
        await tap(handle, link);
        const started = Date.now();
        const snapshot = await observe(handle);
        expect(snapshot.location, link).toBe(`${url}/opener`);
        expect(Date.now() - started, link).toBeLessThan(1_000);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(await tabsOf(handle), link).toEqual({ count: 1, focused: 0 });
      }
    });
  });

  it('closing the app also closes a tab the app was still opening', async () => {
    await withAttempt(async (handle) => {
      const { root } = (await chromiumOf(handle).worker.acquireBrowser(shown().signal)).connection;
      const popups = new Set<string>();
      const off = root.on('Target.attachedToTarget', ({ targetInfo }) => {
        if (targetInfo.openerId !== undefined) popups.add(targetInfo.targetId);
      });
      const openPopups = async () => {
        const { targetInfos } = await root.send('Target.getTargets');
        return targetInfos.filter(({ targetId }) => popups.has(targetId)).length;
      };
      try {
        await tap(handle, 'Open link');
        await handle.closeApp(shown());
        await expect.poll(() => popups.size, { timeout: 10_000 }).toBe(1);
        await expect.poll(openPopups, { timeout: 10_000 }).toBe(0);
        expect((await handle.screens.list(shown())).screens).toEqual([]);
      } finally {
        off();
      }
    });
  });

  it('reads in flight when the app closes the shown tab repeat on the tab shown next', async () => {
    await withAttempt(async (handle) => {
      await focusOpened(handle, () => tap(handle, 'Open briefly'));
      await screenAt(handle, '/popup');
      const failures: unknown[] = [];
      const repeated = <T>(read: () => Promise<T>): Promise<T | undefined> => read().catch((cause: unknown) => {
        failures.push(cause);
        return undefined;
      });
      const until = Date.now() + 5_000;
      const locations = new Set<string>();
      while (!locations.has(`${url}/opener`) && Date.now() < until) {
        const [snapshot] = await Promise.all([
          repeated(() => observe(handle)),
          repeated(() => handle.locate(HEADING, shown())),
        ]);
        if (snapshot !== undefined) locations.add(snapshot.location ?? '');
      }
      for (const cause of failures) {
        expect(cause).toMatchObject({ code: 'NODE_STALE', retryable: true, message: 'the tab closed while it was read' });
      }
      expect([...locations]).toEqual([`${url}/popup`, `${url}/opener`]);
    });
  });

  it('a target="_blank" link opens a tab, and a tab the app wrote with no navigation or a javascript: URL reads once focused', async () => {
    await withAttempt(async (handle) => {
      await tap(handle, 'Open link');
      await withTabs(handle, 2);
      await tap(handle, 'Write tab');
      await withTabs(handle, 3);
      expect(await tabsOf(handle)).toEqual({ count: 3, focused: 0 });
      await focus(handle, 2);
      await expect.poll(async () => flatten((await observe(handle)).root).some((node) => node.text === 'Code TAB-88421'), { timeout: 10_000 }).toBe(true);
      expect(await tabsOf(handle)).toEqual({ count: 3, focused: 2 });
      await focus(handle, 0);
      await tap(handle, 'Write script tab');
      await withTabs(handle, 4);
      await focus(handle, 3);
      await expect.poll(async () => flatten((await observe(handle)).root).some((node) => node.text === 'Code TAB-51907'), { timeout: 10_000 }).toBe(true);
    });
  });

  it('modifier-clicking a plain link opens a new tab or window without waiting for the opener to navigate', async () => {
    await withAttempt(async (handle) => {
      const link = flatten((await observe(handle)).root).find((candidate) => candidate.name === 'Plain link');
      expect(link).toBeDefined();
      await handle.perform(link!.ref, { kind: 'tap', modifiers: ['ControlOrMeta'] }, call({ timeoutMs: 3_000 }));
      await withTabs(handle, 2);
      await handle.perform(link!.ref, { kind: 'tap', modifiers: ['Shift'] }, call({ timeoutMs: 3_000 }));
      await withTabs(handle, 3);
      expect((await observe(handle)).location).toBe(`${url}/opener`);
    });
  });

  it('screens.focus and screens.close take a tab by its id and refuse one that is not open', async () => {
    await withAttempt(async (handle) => {
      const closed = { code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' };
      await tap(handle, 'Open window');
      await withTabs(handle, 2);
      const popup = await idAt(handle, 1);
      await handle.screens.focus({ id: popup }, shown());
      await screenAt(handle, '/popup');
      expect(await tabsOf(handle)).toEqual({ count: 2, focused: 1 });
      await expect(handle.screens.focus({ id: 'no-such-tab' }, shown())).rejects.toMatchObject(closed);
      await handle.screens.close({ id: popup }, shown());
      expect((await observe(handle)).location).toBe(`${url}/opener`);
      await expect(handle.screens.close({ id: popup }, shown())).rejects.toMatchObject(closed);
      await expect(handle.screens.focus({ id: popup }, shown())).rejects.toMatchObject(closed);
      await tap(handle, 'Open window');
      await withTabs(handle, 2);
      await handle.screens.close({ id: await idAt(handle, 1) }, shown());
      expect((await observe(handle)).location).toBe(`${url}/opener`);
      expect(await tabsOf(handle)).toEqual({ count: 1, focused: 0 });
    });
  });

  it('two closeTab calls at once leave one tab open: the second sees the first', async () => {
    const { session, open } = createHandleSession({ engine, targetName: 'web', artifactsDir: projectRoot });
    await open(worker, { signal: new AbortController().signal });
    try {
      await session.app.navigate(`${url}/opener`, shown());
      const button: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Open window', exact: true } } };
      const [node] = await session.locateNodes(button, shown());
      await session.perform(node!.ref, { kind: 'tap' }, shown());
      await expect.poll(async () => (await session.observe(shown())).tabs?.count, { timeout: 10_000 }).toBe(2);
      const closes = await Promise.allSettled([session.app.closeTab(1, shown()), session.app.closeTab(0, shown())]);
      expect(closes.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
      expect((closes[1] as PromiseRejectedResult).reason).toMatchObject({ code: 'ACTION_FAILED', message: 'the last open tab cannot be closed' });
      const after = await session.observe(shown());
      expect(after.location).toBe(`${url}/opener`);
      expect(after.tabs).toBeUndefined();
    } finally {
      await session.close(shown());
    }
  });

  it('a tab closed out of order hands the screen to its nearest open opener', async () => {
    await withAttempt(async (handle, browser) => {
      const middle = await focusOpened(handle, async () => { await browser.shown.evaluate("document.querySelector('a').click()"); });
      await focusOpened(handle, async () => { await browser.shown.evaluate("document.querySelectorAll('button')[1].click()"); });
      expect(await browser.shown.url()).toBe(`${url}/nested`);
      await handle.screens.close({ id: middle }, shown());
      expect(await tabsOf(handle)).toEqual({ count: 2, focused: 1 });
      await tap(handle, 'Close nested');
      await screenAt(handle, '/opener');
      expect(await tabsOf(handle)).toEqual({ count: 1, focused: 0 });
    });
  });

  it('a new background tab shares the context and becomes active on focus', async () => {
    await withAttempt(async (handle, browser) => {
      await browser.shown.evaluate("document.cookie = 'shared=yes'");
      const tab = await handle.screens.open!(shown());
      await handle.screens.focus({ id: tab.id }, shown());
      expect(await browser.shown.url()).toBe('about:blank');
      await browser.shown.navigate('/nested');
      expect(await browser.shown.evaluate('document.cookie')).toBe('shared=yes');
      expect(await tabsOf(handle)).toEqual({ count: 2, focused: 1 });
    });
  });

  it('the video keeps a segment per tab shown and drops the one a tab that closed itself could not flush', async () => {
    await withAttempt(async (handle) => {
      await handle.artifacts.startVideo!(shown());
      await focusOpened(handle, () => tap(handle, 'Open window'));
      await screenAt(handle, '/popup');
      await tap(handle, 'Close me');
      await screenAt(handle, '/opener');
      const segments = await handle.artifacts.stopVideo!(shown());
      const written = readdirSync(handle.dir).filter((name) => name.endsWith('.webm'));
      expect(written).toEqual(expect.arrayContaining(['video.webm', 'video-part3.webm']));
      expect(segments).toHaveLength(written.length);
      for (const segment of segments) {
        if (!('data' in segment)) throw new Error(`expected a video file, got a link to ${segment.url}`);
        expect(segment.data.size).toBeGreaterThan(0);
      }
    });
  });
});
