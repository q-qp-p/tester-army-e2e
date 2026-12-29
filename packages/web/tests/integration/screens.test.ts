import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { flatten } from '../helpers/dom-page.ts';
import {
  FIRST_SCREEN,
  type EngineCall,
  type EngineScreen,
  type EngineSnapshot,
  type LocatorExpression,
  type SemanticNode,
} from '@e2e-dev/core/engine';
import { locatorInternals } from '@e2e-dev/core/lib/locator/screen';
import type { WebScreen } from '../../src/index.ts';
import { driverOf, call, drive, startWorker, testStep, type Driver, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const PAGES: Readonly<Record<string, string>> = {
  '/opener': `<!doctype html><title>Opener</title><h1>Opener</h1>
    <button onclick="window.open('/popup', '_blank')">Open window</button>
    <button id="count" onclick="this.dataset.taps = String(Number(this.dataset.taps ?? 0) + 1)">Count</button>
    <input aria-label="Note">
    <div style="height: 3000px"></div>`,
  '/popup': `<!doctype html><title>Popup</title><h1>Popup</h1>
    <button id="count" onclick="this.dataset.taps = String(Number(this.dataset.taps ?? 0) + 1)">Count</button>
    <input aria-label="Note">
    <a id="export" href="/export">Export</a>
    <div draggable="true" id="source" ondragstart="event.dataTransfer.setData('text/plain', 'moved')">Source</div>
    <div id="sink" ondragover="event.preventDefault()" ondrop="this.textContent = event.dataTransfer.getData('text/plain')" style="height: 40px">Sink</div>
    <div style="height: 3000px"></div>`,
  '/other': '<!doctype html><title>Other</title><h1>Other</h1>',
  '/busy': '<!doctype html><title>Busy</title><h1>Busy</h1><script>addEventListener("load", () => setTimeout(() => { for (;;); }, 0))</script>',
};

const role = (value: string): LocatorExpression => ({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value, exact: true } } });
const selector = (value: string): LocatorExpression => ({ kind: 'custom', type: 'selector', value });
const HEADING = role('heading');
const COUNT = selector('#count');
const NOTE = selector('input');
const TAPS = "document.querySelector('#count').dataset.taps ?? '0'";

const TIMEOUTS = { action: 30_000, test: 30_000 };

function at(screen?: string): EngineCall {
  return call({ timeoutMs: 30_000, ...(screen === undefined ? {} : { screenId: screen }) });
}

describe('screens', () => {
  const held: (() => void)[] = [];
  const stalls = new Map<string, () => void>();
  let server: Server;
  let url: string;
  let projectRoot: string;
  let worker: AnyWorker;

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/export') {
        response.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="export.csv"' });
        response.end('a,b\n');
        return;
      }
      if (request.url !== undefined && (request.url.startsWith('/cue/') || request.url.startsWith('/stall/'))) {
        stalls.set(request.url, () => response.end());
        return;
      }
      if (request.url === '/held') {
        held.push(() => {
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(PAGES['/other']);
        });
        return;
      }
      const page = PAGES[request.url ?? ''];
      response.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html' });
      response.end(page ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-screens-'));
    ({ worker } = await startWorker({ app: { url: `${url}/` } }, { projectRoot }));
  });

  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(10_000) });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(projectRoot, { recursive: true, force: true });
  });

  type Members = Pick<WebScreen, 'url' | 'evaluate'> & { locator(selector: string): LocatorExpression };

  interface Opened {
    readonly handle: AnySurface;
    readonly browser: Driver;
    readonly members: (screen: string) => Members;
    readonly traced: EngineSnapshot[];
    readonly went: string[];
  }

  async function withHandle(body: (opened: Opened) => Promise<void>): Promise<void> {
    const traced: EngineSnapshot[] = [];
    const went: string[] = [];
    const handle = await worker.launch({
      signal: new AbortController().signal,
      traced: true,
      onEvent: (event) => {
        if (event.type === 'snapshot') traced.push(event.snapshot);
        if (event.type === 'navigation') went.push(event.line);
      },
    });
    const members = (screen: string): Members => {
      const step = testStep([], TIMEOUTS, screen);
      const own = drive(handle, step).shown;
      return {
        url: () => handle.screens.url(at(screen)),
        evaluate: own.evaluate,
        locator: (target) => {
          const internals = locatorInternals(own.locator(target));
          if (internals === undefined) throw new Error('not a locator e2e made');
          return internals.expression;
        },
      };
    };
    try {
      await handle.navigate({ url: `${url}/opener` }, at(FIRST_SCREEN));
      await body({ handle, traced, went, members, browser: driverOf(handle, [], TIMEOUTS) });
    } finally {
      await handle.dispose({ signal: AbortSignal.timeout(10_000) });
    }
  }

  async function stallOnCue(screen: Members): Promise<{ block(): Promise<void>; release(): void }> {
    const id = randomUUID();
    await screen.evaluate(`void fetch('/cue/${id}').then(() => {
      const request = new XMLHttpRequest();
      request.open('GET', '/stall/${id}', false);
      request.send();
    })`);
    return {
      async block() {
        await expect.poll(() => stalls.has(`/cue/${id}`), { timeout: 10_000 }).toBe(true);
        stalls.get(`/cue/${id}`)?.();
        await expect.poll(() => stalls.has(`/stall/${id}`), { timeout: 10_000 }).toBe(true);
      },
      release() {
        stalls.get(`/stall/${id}`)?.();
      },
    };
  }

  const list = async (handle: AnySurface): Promise<readonly EngineScreen[]> => (await handle.screens.list(at())).screens;
  const active = async (handle: AnySurface) => {
    const { screens, activeId } = await handle.screens.list(at());
    return screens.map(({ id }) => id === activeId);
  };
  const focus = (handle: AnySurface, id: string): Promise<void> => handle.screens.focus({ id }, at());
  const close = (handle: AnySurface, id: string): Promise<void> => handle.screens.close({ id }, at());

  async function tap(handle: AnySurface, expression: LocatorExpression, screen?: string): Promise<void> {
    const [node] = await handle.locate(expression, at(screen));
    await handle.perform(node!.ref, { kind: 'tap' }, at(screen));
  }

  async function openPopup(handle: AnySurface): Promise<EngineScreen> {
    await tap(handle, selector('button[onclick*="window.open"]'), FIRST_SCREEN);
    let popup: EngineScreen | undefined;
    await expect.poll(async () => {
      popup = (await list(handle)).find((screen) => screen.title === 'Popup');
      return popup;
    }, { timeout: 10_000 }).toBeDefined();
    return popup!;
  }

  it('lists the tabs in opening order, with the one shown and the first', async () => {
    await withHandle(async ({ handle }) => {
      const [first] = await list(handle);
      expect(await list(handle)).toEqual([{ id: first!.id, title: 'Opener', location: `${url}/opener` }]);
      const popup = await openPopup(handle);
      expect(await list(handle)).toEqual([
        { id: first!.id, title: 'Opener', location: `${url}/opener` },
        { id: popup.id, title: 'Popup', location: `${url}/popup` },
      ]);
      expect(popup.id).not.toBe(first!.id);
    });
  });

  it('an operation naming the first screen keeps reading the first tab after a popup became the focused one', async () => {
    await withHandle(async ({ handle }) => {
      const popup = await openPopup(handle);
      await focus(handle, popup.id);
      expect(await active(handle)).toEqual([false, true]);
      expect((await handle.observe({}, at())).location).toBe(`${url}/popup`);
      const first = await handle.observe({}, at(FIRST_SCREEN));
      expect(first.location).toBe(`${url}/opener`);
      expect((await handle.locate(HEADING, at(FIRST_SCREEN))).map((node) => node.name)).toEqual(['Opener']);
      await tap(handle, COUNT, FIRST_SCREEN);
      expect(await active(handle)).toEqual([false, true]);
    });
  });

  it('a named popup is read and acted on in the background, and the trace is told its screen', async () => {
    await withHandle(async ({ handle, members, traced }) => {
      const popup = await openPopup(handle);
      const on = at(popup.id);
      const observed = await handle.observe({}, on);
      expect(observed.location).toBe(`${url}/popup`);
      const count = flatten(observed.root).find((node) => node.name === 'Count')!;
      traced.length = 0;
      await handle.perform(count.ref, { kind: 'tap' }, on);
      expect(traced.at(-1)?.location).toBe(`${url}/popup`);
      expect(await members(popup.id).evaluate(TAPS)).toBe('1');
      expect(await members(FIRST_SCREEN).evaluate(TAPS)).toBe('0');

      await tap(handle, NOTE, popup.id);
      await handle.keyboard.type({ text: 'in the popup', replace: false }, on);
      await handle.keyboard.press({ key: '!' }, on);
      expect(await members(popup.id).evaluate("document.querySelector('input').value")).toBe('in the popup!');
      expect(await members(FIRST_SCREEN).evaluate("document.querySelector('input').value")).toBe('');

      await handle.performAt({ x: 5, y: 5 }, { kind: 'tap' }, on);
      await handle.perform(observed.root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, on);
      await expect.poll(() => members(popup.id).evaluate('window.scrollY > 0')).toBe(true);
      expect(await members(FIRST_SCREEN).evaluate('window.scrollY')).toBe(0);

      const [source] = await handle.locate(selector('#source'), on);
      const [sink] = await handle.locate(selector('#sink'), on);
      await handle.perform(source!.ref, { kind: 'dragTo', target: sink!.ref }, on);
      expect(await members(popup.id).evaluate("document.querySelector('#sink').textContent")).toBe('moved');
      expect((await handle.measureViewportIntersection(sink!.ref, on)).intersects).toBe(true);

      const shot = new Uint8Array(await (await handle.artifacts.screenshot({}, on)).arrayBuffer());
      expect([...shot.subarray(1, 4)].map((byte) => String.fromCharCode(byte)).join('')).toBe('PNG');

      await handle.navigate({ url: `${url}/other` }, on);
      expect((await handle.observe({}, on)).location).toBe(`${url}/other`);
      await handle.back(on);
      expect((await handle.observe({}, on)).location).toBe(`${url}/popup`);

      expect(await active(handle)).toEqual([true, false]);
      expect((await handle.observe({}, at())).location).toBe(`${url}/opener`);
    });
  });

  it('locates and acts on two tabs in turn, each with its own references', async () => {
    await withHandle(async ({ handle, members }) => {
      const popup = await openPopup(handle);
      const first = at(FIRST_SCREEN);
      const second = at(popup.id);
      const [onFirst] = await handle.locate(COUNT, first);
      const [onSecond] = await handle.locate(COUNT, second);
      const seenFirst = flatten((await handle.observe({}, first)).root).find((node) => node.name === 'Count')!;
      const seenSecond = flatten((await handle.observe({}, second)).root).find((node) => node.name === 'Count')!;
      const [onShown] = await handle.locate(COUNT, at());
      expect(new Set([onFirst!.ref.id, onSecond!.ref.id, seenFirst.ref.id, seenSecond.ref.id, onShown!.ref.id]).size).toBe(5);

      for (let round = 0; round < 3; round += 1) {
        await handle.perform(onFirst!.ref, { kind: 'tap' }, first);
        await handle.perform(onSecond!.ref, { kind: 'tap' }, second);
        await handle.perform(seenSecond.ref, { kind: 'tap' }, second);
        await handle.perform(seenFirst.ref, { kind: 'tap' }, first);
        await handle.perform(onShown!.ref, { kind: 'tap' }, at());
        expect((await handle.locate(HEADING, second)).map((node) => node.name)).toEqual(['Popup']);
        expect((await handle.locate(HEADING, first)).map((node) => node.name)).toEqual(['Opener']);
      }
      expect(await members(FIRST_SCREEN).evaluate(TAPS)).toBe('9');
      expect(await members(popup.id).evaluate(TAPS)).toBe('6');

      await focus(handle, popup.id);
      await handle.perform(onFirst!.ref, { kind: 'tap' }, first);
      await handle.perform(onSecond!.ref, { kind: 'tap' }, at());
      expect(await members(FIRST_SCREEN).evaluate(TAPS)).toBe('10');
      expect(await members(popup.id).evaluate(TAPS)).toBe('7');
    });
  });

  it('observations of two tabs at once each publish their own tree', async () => {
    await withHandle(async ({ handle }) => {
      const popup = await openPopup(handle);
      const snapshots = await Promise.all([
        handle.observe({}, at(FIRST_SCREEN)),
        handle.observe({}, at(popup.id)),
        handle.observe({}, at()),
        handle.observe({}, at(popup.id)),
      ]);
      expect(snapshots.map((snapshot) => snapshot.location)).toEqual([`${url}/opener`, `${url}/popup`, `${url}/opener`, `${url}/popup`]);
      const latestOf = (snapshot: EngineSnapshot): SemanticNode => flatten(snapshot.root).find((node) => node.name === 'Count')!;
      await handle.perform(latestOf(snapshots[2]!).ref, { kind: 'tap' }, at(FIRST_SCREEN));
      await handle.perform(latestOf(snapshots[3]!).ref, { kind: 'tap' }, at(popup.id));
    });
  });

  it('refuses a reference from one tab in an operation that names another', async () => {
    await withHandle(async ({ handle, members }) => {
      const popup = await openPopup(handle);
      const [onFirst] = await handle.locate(COUNT, at(FIRST_SCREEN));
      const seenSecond = flatten((await handle.observe({}, at(popup.id))).root).find((node) => node.name === 'Count')!;
      await expect(handle.perform(onFirst!.ref, { kind: 'tap' }, at(popup.id))).rejects.toMatchObject({ code: 'NODE_STALE' });
      await expect(handle.perform(seenSecond.ref, { kind: 'tap' }, at(FIRST_SCREEN))).rejects.toMatchObject({ code: 'NODE_STALE' });
      await expect(handle.perform(seenSecond.ref, { kind: 'tap' }, at())).rejects.toMatchObject({ code: 'NODE_STALE' });
      await expect(handle.measureViewportIntersection(seenSecond.ref, at(FIRST_SCREEN))).rejects.toMatchObject({ code: 'NODE_STALE' });
      expect(await members(FIRST_SCREEN).evaluate(TAPS)).toBe('0');
      expect(await members(popup.id).evaluate(TAPS)).toBe('0');
    });
  });

  it('a named tab that has closed fails the call, and its references are stale on the tab shown', async () => {
    await withHandle(async ({ handle, members }) => {
      const popup = await openPopup(handle);
      const on = at(popup.id);
      const [count] = await handle.locate(COUNT, on);
      await close(handle, popup.id);
      expect((await list(handle)).map((screen) => screen.title)).toEqual(['Opener']);
      const closed = { code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' };
      await expect(handle.observe({}, on)).rejects.toMatchObject(closed);
      await expect(handle.locate(HEADING, on)).rejects.toMatchObject(closed);
      await expect(handle.perform(count!.ref, { kind: 'tap' }, on)).rejects.toMatchObject(closed);
      await expect(handle.keyboard.press({ key: 'a' }, on)).rejects.toMatchObject(closed);
      await expect(handle.navigate({ url: `${url}/other` }, on)).rejects.toMatchObject(closed);
      await expect(handle.artifacts.screenshot({}, on)).rejects.toMatchObject(closed);
      await expect(members(popup.id).url()).rejects.toMatchObject(closed);
      await expect(focus(handle, popup.id)).rejects.toMatchObject(closed);
      await expect(close(handle, popup.id)).rejects.toMatchObject(closed);
      await expect(handle.perform(count!.ref, { kind: 'tap' }, at())).rejects.toMatchObject({ code: 'NODE_STALE' });
    });
  });

  it('an engine key press that closes its own tab succeeds', async () => {
    await withHandle(async ({ handle, members }) => {
      const popup = await openPopup(handle);
      await members(popup.id).evaluate("(document.querySelector('input').onkeydown = (event) => { if (event.key === 'Enter') window.close(); }, null)");
      await tap(handle, NOTE, popup.id);
      await expect(handle.keyboard.press({ key: 'Enter' }, at(popup.id))).resolves.toBeUndefined();
      await expect.poll(async () => (await list(handle)).map((screen) => screen.title)).toEqual(['Opener']);
    });
  });

  it('a closed first screen never reads the popup and a navigation revives it', async () => {
    await withHandle(async ({ handle }) => {
      const popup = await openPopup(handle);
      const [opener] = await list(handle);
      await close(handle, FIRST_SCREEN);
      expect((await handle.screens.list(at())).primaryId).toBeUndefined();
      expect(await list(handle)).toEqual([{ id: popup.id, title: 'Popup', location: `${url}/popup` }]);
      const closed = { code: 'ACTION_FAILED', message: 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones' };
      await expect(handle.observe({}, at(FIRST_SCREEN))).rejects.toMatchObject(closed);
      expect((await handle.observe({}, at())).location).toBe(`${url}/popup`);

      await close(handle, popup.id);
      expect(await list(handle)).toEqual([]);
      await handle.navigate({ url: `${url}/other` }, at(FIRST_SCREEN));
      const [reopened] = await list(handle);
      expect(reopened).toMatchObject({ title: 'Other' });
      expect([opener!.id, popup.id]).not.toContain(reopened!.id);
      expect((await handle.observe({}, at(FIRST_SCREEN))).location).toBe(`${url}/other`);
    });
  });

  it('the browser hears a response, a request, and a download from a tab that is not the focused one', async () => {
    await withHandle(async ({ handle, browser, members }) => {
      const popup = await openPopup(handle);
      await focus(handle, popup.id);
      const [response, request] = await Promise.all([
        browser.waitForResponse('**/other', { timeout: 10_000 }),
        browser.waitForRequest((candidate) => candidate.url.endsWith('/other'), { timeout: 10_000 }),
        members(FIRST_SCREEN).evaluate("fetch('/other').then((answer) => answer.status)"),
      ]);
      expect(response).toMatchObject({ url: `${url}/other`, status: 200 });
      expect(await response.text()).toContain('Other');
      expect(request).toMatchObject({ url: `${url}/other`, method: 'GET' });

      await focus(handle, FIRST_SCREEN);
      const download = await browser.waitForDownload(() => tap(handle, selector('#export'), popup.id), { timeout: 10_000 });
      expect(download.suggestedFilename).toBe('export.csv');
      expect(existsSync(download.path)).toBe(true);
    });
  });

  it('the trace leaves a navigation the engine made in a background tab to its step, and tells one the app made there', async () => {
    await withHandle(async ({ handle, members, went }) => {
      const popup = await openPopup(handle);
      await handle.navigate({ url: '/other' }, at(popup.id));
      await members(popup.id).evaluate("setTimeout(() => { location.href = '/popup'; }, 0)");
      await expect.poll(() => [...went], { timeout: 10_000 }).toContain(`a background tab navigated to ${url}/popup`);
      expect(went.filter((line) => line.endsWith('/other'))).toEqual([]);
    });
  });

  it('a navigation of the tab shown stays that tab\'s when another tab is shown while it runs', async () => {
    await withHandle(async ({ handle, browser, went }) => {
      const popup = await openPopup(handle);
      const going = browser.shown.navigate('/held');
      await expect.poll(() => held.length, { timeout: 10_000 }).toBe(1);
      await focus(handle, popup.id);
      held.pop()!();
      await going;
      expect((await handle.observe({}, at(FIRST_SCREEN))).location).toBe(`${url}/held`);
      expect(went.filter((line) => line.endsWith('/held'))).toEqual([]);
    });
  });

  it('a route that aborts a navigation after another tab is shown is still the cause it fails with', async () => {
    await withHandle(async ({ handle, browser }) => {
      const popup = await openPopup(handle);
      await browser.route('**/aborted', async (route) => {
        await focus(handle, popup.id);
        await route.abort();
      });
      await expect(browser.shown.navigate('/aborted')).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining(`navigation failed: a route aborted the request for ${url}/aborted`),
      });
    });
  });

  it('screens.open gives a blank tab that is neither the focused one nor the first', async () => {
    await withHandle(async ({ handle, members }) => {
      const opened = await handle.screens.open!(at());
      expect(opened).toMatchObject({ title: '', location: 'about:blank' });
      const { primaryId, activeId, screens } = await handle.screens.list(at());
      expect(primaryId).toBe(screens[0]!.id);
      expect(activeId).toBe(primaryId);
      expect(screens[1]).toEqual(opened);
      expect((await handle.observe({}, at())).location).toBe(`${url}/opener`);
      await handle.navigate({ url: '/other' }, at(opened.id));
      expect(await members(opened.id).url()).toBe(`${url}/other`);
      expect(await active(handle)).toEqual([true, false]);
    });
  });

  it('refuses to add a background tab after the last screen closed', async () => {
    await withHandle(async ({ handle }) => {
      await close(handle, FIRST_SCREEN);
      await expect(handle.screens.open!(at())).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(await list(handle)).toEqual([]);
    });
  });

  it('lists a tab too busy to say its title with the title the browser shows, holding no other tab back', async () => {
    await withHandle(async ({ handle }) => {
      const opened = await handle.screens.open!(at());
      await handle.navigate({ url: '/busy' }, at(opened.id));
      const listed = await handle.screens.list({ ...at(), timeoutMs: 10_000 });
      expect(listed.screens.map(({ title, location }) => ({ title, location }))).toEqual([{ title: 'Opener', location: `${url}/opener` }, { title: 'Busy', location: `${url}/busy` }]);
    });
  });

  it('activate shows a tab to the calls that name none, and close hands the screen back', async () => {
    await withHandle(async ({ handle, browser }) => {
      const popup = await openPopup(handle);
      await focus(handle, popup.id);
      expect(await browser.shown.url()).toBe(`${url}/popup`);
      expect(await active(handle)).toEqual([false, true]);
      await focus(handle, FIRST_SCREEN);
      expect(await browser.shown.url()).toBe(`${url}/opener`);
      await focus(handle, popup.id);
      await close(handle, popup.id);
      expect(await browser.shown.url()).toBe(`${url}/opener`);
      expect(await list(handle)).toMatchObject([{ title: 'Opener' }]);
    });
  });

  it('each screen has url, navigate, evaluate, and locator on its own tab, in the background', async () => {
    await withHandle(async ({ handle, browser, members }) => {
      const popup = await openPopup(handle);
      const screen = members(popup.id);
      expect(await screen.url()).toBe(`${url}/popup`);
      expect(await screen.evaluate('document.title')).toBe('Popup');
      expect(await screen.evaluate((suffix: string) => document.title + suffix, '!')).toBe('Popup!');
      expect(screen.locator('#count')).toEqual(COUNT);
      expect((await handle.locate(screen.locator('h1'), at(popup.id))).map((node) => node.name)).toEqual(['Popup']);
      expect(() => screen.locator('')).toThrow(/screen\.locator\(\) requires a nonempty selector/);

      await handle.navigate({ url: '/other' }, at(popup.id));
      expect(await screen.url()).toBe(`${url}/other`);
      expect(await members(FIRST_SCREEN).url()).toBe(`${url}/opener`);
      expect(await browser.shown.url()).toBe(`${url}/opener`);
      expect(await active(handle)).toEqual([true, false]);

      await focus(handle, popup.id);
      expect(await members(FIRST_SCREEN).evaluate('document.title')).toBe('Opener');
      expect(await browser.shown.evaluate('document.title')).toBe('Other');
    });
  });

  it('a viewport a test asked for reaches a background tab when a call names it', async () => {
    await withHandle(async ({ handle, browser, members }) => {
      const popup = await openPopup(handle);
      await browser.setViewport({ width: 640, height: 480 });
      expect(await members(popup.id).evaluate('window.innerWidth')).toBe(640);
      await handle.resize({ width: 500, height: 400 }, at(popup.id));
      expect(await members(popup.id).evaluate('window.innerWidth')).toBe(500);
      expect(await members(FIRST_SCREEN).evaluate('window.innerWidth')).toBe(500);
    });
  });

  it('a popup gets the size its window.open features ask for, and a later popup the context viewport', async () => {
    await withHandle(async ({ handle, members }) => {
      await members(FIRST_SCREEN).evaluate("void window.open('/other', 'wallet', 'popup,width=480,height=640')");
      let wallet: EngineScreen | undefined;
      await expect.poll(async () => {
        wallet = (await list(handle)).find((screen) => screen.title === 'Other');
        return wallet;
      }, { timeout: 10_000 }).toBeDefined();
      expect(await members(wallet!.id).evaluate('JSON.stringify([innerWidth, innerHeight])')).toBe('[480,640]');
      const popup = await openPopup(handle);
      expect(await members(popup.id).evaluate('JSON.stringify([innerWidth, innerHeight])')).toBe('[1280,720]');
    });
  });

  it('sends no key to a background tab whose setup outlasted the call', async () => {
    await withHandle(async ({ handle, browser, members }) => {
      const popup = await openPopup(handle);
      await tap(handle, NOTE, popup.id);
      await handle.observe({}, at(popup.id));
      const stall = await stallOnCue(members(popup.id));
      await browser.setViewport({ width: 640, height: 480 });
      try {
        await stall.block();
        await expect(handle.keyboard.press({ key: 'a' }, { ...at(popup.id), timeoutMs: 300 })).rejects.toThrow(/timed out/);
      } finally {
        stall.release();
      }
      await expect.poll(() => members(popup.id).evaluate('window.innerWidth'), { timeout: 10_000 }).toBe(640);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await members(popup.id).evaluate("document.querySelector('input').value")).toBe('');
    });
  });

  it('navigates no background tab whose setup outlasted the call', async () => {
    await withHandle(async ({ handle, browser, members }) => {
      const popup = await openPopup(handle);
      const stall = await stallOnCue(members(popup.id));
      await browser.setViewport({ width: 640, height: 480 });
      try {
        await stall.block();
        await expect(handle.navigate({ url: `${url}/other` }, { ...at(popup.id), timeoutMs: 300 })).rejects.toThrow(/timed out/);
      } finally {
        stall.release();
      }
      await expect.poll(() => members(popup.id).evaluate('window.innerWidth'), { timeout: 10_000 }).toBe(640);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await members(popup.id).url()).toBe(`${url}/popup`);
    });
  });

  it('the first screen after a restart is the new first tab', async () => {
    await withHandle(async ({ handle }) => {
      const popup = await openPopup(handle);
      const [before] = await list(handle);
      const [heading] = await handle.locate(HEADING, at(FIRST_SCREEN));
      await handle.openApp({ restart: true }, at());
      const after = await list(handle);
      expect(after).toMatchObject([{ location: `${url}/` }]);
      expect([before!.id, popup.id]).not.toContain(after[0]!.id);
      await handle.navigate({ url: `${url}/other` }, at(FIRST_SCREEN));
      expect((await handle.observe({}, at(FIRST_SCREEN))).location).toBe(`${url}/other`);
      expect((await handle.locate(HEADING, at(after[0]!.id))).map((node) => node.name)).toEqual(['Other']);
      await expect(handle.perform(heading!.ref, { kind: 'tap' }, at(FIRST_SCREEN))).rejects.toMatchObject({ code: 'NODE_STALE' });
      await expect(handle.observe({}, at(popup.id))).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    });
  });
});
