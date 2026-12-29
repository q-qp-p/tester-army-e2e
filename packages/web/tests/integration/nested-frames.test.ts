import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { launch, prepare } from '@e2e-dev/core';
import type { LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { web } from '../../src/index.ts';
import * as install from '../../src/install.ts';
import { testPage, type TestPage, call, chromiumOf, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

function attribute(html: string): string {
  return html.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function withinFrames(selectors: readonly string[], source: LocatorExpression): LocatorExpression {
  return selectors.reduceRight<LocatorExpression>(
    (inner, selector) => ({ kind: 'custom', type: 'frame', value: selector, source: inner }),
    source,
  );
}

function forObservedTarget(node: SemanticNode, source: LocatorExpression, path = node.framePath!): LocatorExpression {
  return { kind: 'custom', type: 'observedTarget', value: [node.ref.id, ...path], source };
}

const TWIN_FRAME = '<iframe class="twin" title="twin" srcdoc="<p>twin</p>"></iframe>';
const DEEP_DOCUMENT = '<button>Deep button</button>';
const INNER_DOCUMENT =
  '<button onclick="this.textContent = \'Inner clicked\'">Inner button</button>' +
  `<iframe id="deep" title="deep" srcdoc="${attribute(DEEP_DOCUMENT)}"></iframe>`;
const OUTER_DOCUMENT =
  `<h2>Outer</h2><iframe id="inner" title="inner" style="border:7px solid;padding:5px" srcdoc="${attribute(INNER_DOCUMENT)}"></iframe>` +
  TWIN_FRAME +
  TWIN_FRAME;
const HOST_DOCUMENT =
  '<h1>Host</h1><iframe id="aside" title="aside" srcdoc="<p>aside</p>"></iframe>' +
  TWIN_FRAME +
  `<iframe id="outer" title="outer" srcdoc="${attribute(OUTER_DOCUMENT)}"></iframe>`;

function buttonNamed(name: string): LocatorExpression {
  return {
    kind: 'query',
    query: {
      kind: 'role',
      value: { kind: 'string', value: 'button', exact: true },
      name: { kind: 'string', value: name, exact: true },
    },
  };
}

function nodeNamed(node: SemanticNode, name: string): SemanticNode | undefined {
  if (node.name === name) return node;
  for (const child of node.children ?? []) {
    const found = nodeNamed(child, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

const CLIPPED_INNER_DOCUMENT =
  '<body style="margin:0">' +
  '<button style="position:absolute;left:0;top:0;width:40px;height:20px">Cut</button>' +
  '<button style="position:absolute;left:50px;top:0;width:40px;height:20px">Gone</button>';
const CLIPPED_OUTER_DOCUMENT =
  '<body style="margin:0;overflow:hidden">' +
  `<iframe id="inner" title="inner" style="position:absolute;left:190px;top:10px;width:100px;height:80px;border:0" srcdoc="${attribute(CLIPPED_INNER_DOCUMENT)}"></iframe>`;
const CLIPPED_HOST_DOCUMENT =
  '<body style="margin:0">' +
  `<iframe id="outer" title="outer" style="width:200px;height:120px;border:0" srcdoc="${attribute(CLIPPED_OUTER_DOCUMENT)}"></iframe>`;

const INNER_BUTTON = buttonNamed('Inner button');
const DEEP_BUTTON = buttonNamed('Deep button');

describe('nested frame locators', () => {
  const engine = web({ app: { url: 'http://127.0.0.1/' } });
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;
  const signal = new AbortController().signal;
  const operation = call({ signal, timeoutMs: 5_000 });
  let page: TestPage;

  beforeAll(async () => {
    ({ worker } = await startWorker(engine));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, operation);
    page = await testPage(handle);
    await page.setContent(HOST_DOCUMENT);
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it('resolves a two-level chain and taps inside the innermost frame', async () => {
    const matches = await handle.locate(withinFrames(['#outer', '#inner'], INNER_BUTTON), operation);
    expect(matches.map((node) => node.name)).toEqual(['Inner button']);
    await handle.perform(matches[0]!.ref, { kind: 'tap' }, operation);
    expect(await page.evaluate(() => document.querySelector<HTMLIFrameElement>('#outer')!.contentDocument!
      .querySelector<HTMLIFrameElement>('#inner')!.contentDocument!.querySelector('button')!.innerText)).toBe('Inner clicked');
  });

  it('reports a located node\'s box in the top-level viewport, past each frame\'s border and padding', async () => {
    const button: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } };
    const [node] = await handle.locate(withinFrames(['#outer', '#inner'], button), operation);
    const expected = await page.evaluate(() => {
      const outer = document.querySelector<HTMLIFrameElement>('#outer')!;
      const inner = outer.contentDocument!.querySelector<HTMLIFrameElement>('#inner')!;
      const { x, y, width, height } = inner.contentDocument!.querySelector('button')!.getBoundingClientRect();
      const left = (frame: HTMLIFrameElement) => frame.getBoundingClientRect().left + frame.clientLeft + parseFloat(getComputedStyle(frame).paddingLeft);
      const top = (frame: HTMLIFrameElement) => frame.getBoundingClientRect().top + frame.clientTop + parseFloat(getComputedStyle(frame).paddingTop);
      return { x: x + left(outer) + left(inner), y: y + top(outer) + top(inner), width, height };
    });
    for (const key of ['x', 'y', 'width', 'height'] as const) expect(node!.rect![key]).toBeCloseTo(expected[key], 3);
  });

  it('resolves a three-level chain, counting the last frame inside the second', async () => {
    const matches = await handle.locate(withinFrames(['#outer', '#inner', '#deep'], DEEP_BUTTON), operation);
    expect(matches.map((node) => node.name)).toEqual(['Deep button']);
    await expect(handle.locate(withinFrames(['#outer', '#deep'], DEEP_BUTTON), operation)).rejects.toMatchObject({
      code: 'FRAME_NOT_FOUND',
      message: 'no frame matches "#deep"',
    });
  });

  it('names the inner selector when the outer frame holds no such frame, even though the page does', async () => {
    await expect(handle.locate(withinFrames(['#outer', '#aside'], INNER_BUTTON), operation)).rejects.toMatchObject({
      code: 'FRAME_NOT_FOUND',
      message: 'no frame matches "#aside"',
      retryable: true,
    });
  });

  it('reports two matching frames inside the outer document as ambiguous, though the page holds one', async () => {
    expect(await page.evaluate(() => document.querySelectorAll('.twin').length)).toBe(1);
    await expect(handle.locate(withinFrames(['#outer', '.twin'], INNER_BUTTON), operation)).rejects.toMatchObject({
      code: 'FRAME_AMBIGUOUS',
      message: '2 frames match ".twin"',
      retryable: false,
    });
  });

  it('rejects a frame selector that matches an element other than an iframe, alone or beside an iframe, rather than reading it as a missing frame', async () => {
    await expect(handle.locate(withinFrames(['#outer', 'h2'], INNER_BUTTON), operation)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(handle.locate(withinFrames([':is(h1, #aside)'], INNER_BUTTON), operation)).rejects.toMatchObject({ code: 'FRAME_AMBIGUOUS' });
  });

  it('enters an iframe whose role attribute is document', async () => {
    await page.setContent('<iframe role="document" srcdoc="<button>Save</button>"></iframe>');
    const matches = await handle.locate(withinFrames(['iframe'], buttonNamed('Save')), operation);
    expect(matches.map((node) => node.name)).toEqual(['Save']);
  });

  it('names a button that the page moves into a frame after a read, as a portal does', async () => {
    await page.setContent('<button id="delete"><span>Delete</span></button><iframe id="portal"></iframe>');
    expect((await handle.locate(buttonNamed('Delete'), operation)).map((node) => node.name)).toEqual(['Delete']);
    await page.evaluate(() => document.querySelector<HTMLIFrameElement>('#portal')!.contentDocument!.body.append(document.querySelector('#delete')!));
    const matches = await handle.locate(withinFrames(['#portal'], buttonNamed('Delete')), operation);
    expect(matches.map((node) => node.name)).toEqual(['Delete']);
  });

  it('enters each frame of a frameset page and taps inside one', async () => {
    const frame = (name: string, html: string) => `<frame name="${name}" src="data:text/html,${encodeURIComponent(html)}">`;
    await page.setContent(`<frameset cols="200,*">${frame('menu', '<button onclick="this.textContent = \'Opened\'">Orders</button>')}${frame('main', '<h1>Dashboard</h1>')}</frameset>`);
    const [orders] = await handle.locate(withinFrames(['frame[name=menu]'], buttonNamed('Orders')), operation);
    await handle.perform(orders!.ref, { kind: 'tap' }, operation);
    expect(await handle.locate(withinFrames(['frame[name=menu]'], buttonNamed('Opened')), operation)).toHaveLength(1);
    const heading: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } };
    expect((await handle.locate(withinFrames(['frame[name=main]'], heading), operation)).map((node) => node.name)).toEqual(['Dashboard']);
  });

  it('observes the documents inside the frames of a frameset page, unless the frameset is aria-hidden', async () => {
    await page.setContent('<frameset cols="200,*"><frame name="menu"><frame name="main"></frameset>');
    await page.evaluate(() => {
      document.querySelector<HTMLFrameElement>('frame[name=main]')!.contentDocument!.body.innerHTML = '<button>Reboot router</button>';
    });
    expect(nodeNamed((await handle.observe({}, operation)).root, 'Reboot router')?.role).toBe('button');
    await page.evaluate(() => document.querySelector('frameset')!.setAttribute('aria-hidden', 'true'));
    expect(nodeNamed((await handle.observe({}, operation)).root, 'Reboot router')).toBeUndefined();
  });

  it('reads a has or hasNot locator from the same frame chain inside each match, and refuses one through other frames', async () => {
    const notes = '<ul><li><strong>Call recap</strong></li><li>Draft</li></ul>';
    await page.setContent(`<iframe id="outer" srcdoc="${attribute(`<iframe id="notes" srcdoc="${attribute(notes)}"></iframe>`)}"></iframe>`);
    const listitem: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'listitem', exact: true } } };
    const recap: LocatorExpression = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Call recap', exact: true } } };
    const items = withinFrames(['#outer', '#notes'], listitem);
    const names = async (expression: LocatorExpression) => (await handle.locate(expression, operation)).map((node) => node.text);
    expect(await names({ kind: 'filter', source: items, has: withinFrames(['#outer', '#notes'], recap) })).toEqual(['Call recap']);
    expect(await names({ kind: 'filter', source: items, hasNot: withinFrames(['#outer', '#notes'], recap) })).toEqual(['Draft']);
    await expect(handle.locate({ kind: 'filter', source: items, has: withinFrames(['#outer'], recap) }, operation)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('rejects a positional path taken by an inserted sibling and an ambiguous path', async () => {
    await page.setContent('<iframe srcdoc="<button>Save</button>"></iframe>');
    const save = nodeNamed((await handle.observe({}, operation)).root, 'Save')!;
    const probe = forObservedTarget(save, buttonNamed('Save'));
    expect(await handle.locate(probe, operation)).toHaveLength(1);
    await page.evaluate(() => new Promise<void>((resolve) => {
      const frame = document.querySelector('iframe')!;
      const sibling = frame.cloneNode(true);
      sibling.addEventListener('load', () => resolve(), { once: true });
      frame.before(sibling);
    }));
    expect(await handle.locate(probe, operation)).toEqual([]);
    expect(await handle.locate(forObservedTarget(save, buttonNamed('Save'), ['iframe']), operation)).toEqual([]);
  });

  it('rejects matches from a sibling that takes the observed frame position for one probe', async () => {
    await page.setContent('<iframe srcdoc="<button>Save</button><button>Save</button>"></iframe>');
    const save = nodeNamed((await handle.observe({}, operation)).root, 'Save')!;
    const probe = forObservedTarget(save, buttonNamed('Save'));
    await page.evaluate(() => new Promise<void>((resolve) => {
      const sibling = document.createElement('iframe');
      sibling.srcdoc = '<button>Save</button>';
      sibling.addEventListener('load', () => resolve(), { once: true });
      document.querySelector('iframe')!.before(sibling);
    }));
    expect(await handle.locate(probe, operation)).toEqual([]);
    await page.evaluate(() => document.querySelector('iframe')!.remove());
    expect(await handle.locate(probe, operation)).toHaveLength(2);
  });

  it('rejects a unique match when another button takes the observed name', async () => {
    await page.setContent('<iframe srcdoc="<button>Save</button><button>Reset</button>"></iframe>');
    const save = nodeNamed((await handle.observe({}, operation)).root, 'Save')!;
    const probe = forObservedTarget(save, buttonNamed('Save'));
    expect(await handle.locate(probe, operation)).toHaveLength(1);
    await page.evaluate(() => {
      const buttons = document.querySelector('iframe')!.contentDocument!.querySelectorAll('button');
      buttons[0]!.textContent = 'Reset';
      buttons[1]!.textContent = 'Save';
    });
    expect(await handle.locate(withinFrames(['iframe'], buttonNamed('Save')), operation)).toHaveLength(1);
    expect(await handle.locate(probe, operation)).toEqual([]);
  });

  it('keeps scopes independent across repeated checks and a shared ancestor', async () => {
    await page.setContent(HOST_DOCUMENT);
    const { root } = await handle.observe({}, operation);
    const inner = nodeNamed(root, 'Inner button')!;
    const deep = nodeNamed(root, 'Deep button')!;
    const probe = forObservedTarget(inner, INNER_BUTTON);
    expect(await handle.locate(probe, operation)).toMatchObject([{ framePath: inner.framePath }]);
    expect(await handle.locate(forObservedTarget(deep, DEEP_BUTTON), operation)).toMatchObject([{ framePath: deep.framePath }]);
    expect(await handle.locate(probe, operation)).toMatchObject([{ framePath: inner.framePath }]);
  });

  it('resolves unions, positions and descendant filters inside the observed document', async () => {
    const rows = '<ul><li><button>Save</button><button>Reset</button></li><li aria-label=Single><button>Save</button></li></ul>';
    await page.setContent(`<button>Reset</button><iframe srcdoc="${rows}"></iframe>`);
    const { root } = await handle.observe({}, operation);
    const save = nodeNamed(root, 'Save')!;
    const row = nodeNamed(root, 'Single')!;
    const buttons: LocatorExpression = { kind: 'union', left: buttonNamed('Save'), right: buttonNamed('Reset') };
    const matches = await handle.locate(forObservedTarget(save, buttons), operation);
    expect(matches.map((node) => node.name)).toEqual(['Save', 'Reset', 'Save']);
    const first = await handle.locate(forObservedTarget(save, { kind: 'index', source: buttons, index: 'first' }), operation);
    expect(first.map((node) => node.name)).toEqual(['Save']);
    const rowsWithSave: LocatorExpression = {
      kind: 'filter',
      source: { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'listitem', exact: true } } },
      has: buttonNamed('Save'),
      hasNot: buttonNamed('Reset'),
    };
    expect((await handle.locate(forObservedTarget(row, rowsWithSave), operation)).map((node) => node.text)).toEqual(['Save']);
  });

  it('checks a filter after an indexed value match in the observed frame', async () => {
    await page.setContent('<input value="shared"><iframe srcdoc="<textarea aria-label=Notes>shared</textarea>"></iframe>');
    const notes = nodeNamed((await handle.observe({}, operation)).root, 'Notes')!;
    const value = { kind: 'string', value: 'shared', exact: true } as const;
    const source: LocatorExpression = { kind: 'index', index: 'first', source: { kind: 'query', query: { kind: 'displayValue', value } } };
    const matches = await handle.locate(forObservedTarget(notes, { kind: 'filter', source, hasText: value }), operation);
    expect(matches.map((node) => node.name)).toEqual(['Notes']);
    expect(await handle.locate(forObservedTarget(notes, { kind: 'filter', source, hasNotText: value }), operation)).toEqual([]);
  });

  it('rejects frame traversal in any branch of an observed query', async () => {
    await page.setContent(HOST_DOCUMENT);
    const inner = nodeNamed((await handle.observe({}, operation)).root, 'Inner button')!;
    const nested = withinFrames(['#deep'], DEEP_BUTTON);
    const expressions: LocatorExpression[] = [
      { kind: 'index', source: nested, index: 'first' },
      { kind: 'union', left: nested, right: INNER_BUTTON },
      { kind: 'union', left: INNER_BUTTON, right: nested },
      { kind: 'filter', source: INNER_BUTTON, has: nested },
      { kind: 'filter', source: INNER_BUTTON, hasNot: nested },
    ];
    for (const expression of expressions) {
      await expect(handle.locate(forObservedTarget(inner, expression), operation)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    }
  });

  it('drops a Chromium probe if the frame navigates while its read is in flight', async () => {
    await page.setContent('<iframe srcdoc="<button>Save</button>"></iframe>');
    const save = nodeNamed((await handle.observe({}, operation)).root, 'Save')!;
    const cdp = chromiumOf(handle).target(undefined).page;
    const callFunction = cdp.callFunction.bind(cdp);
    let navigated = false;
    const read = vi.spyOn(cdp, 'callFunction').mockImplementation(async (...args) => {
      const result = await callFunction(...args);
      if (args[0] !== cdp.mainFrame && !navigated) {
        navigated = true;
        await page.evaluate(() => new Promise<void>((resolve) => {
          const frame = document.querySelector('iframe')!;
          frame.addEventListener('load', () => resolve(), { once: true });
          frame.srcdoc = '<button>Replacement</button>';
        }));
      }
      return result;
    });
    try {
      expect(await handle.locate(forObservedTarget(save, buttonNamed('Save')), operation)).toEqual([]);
      expect(navigated).toBe(true);
    } finally {
      read.mockRestore();
    }
  });

  it.each([
    { destination: 'srcdoc', cached: false },
    { destination: 'srcdoc', cached: true },
    { destination: 'data', cached: false },
    { destination: 'data', cached: true },
  ])('does not read a replacement $destination document (cached handle: $cached)', async ({ destination, cached }) => {
    await page.setContent('<iframe srcdoc="<button>Save</button>"></iframe>');
    const save = nodeNamed((await handle.observe({}, operation)).root, 'Save')!;
    const probe = forObservedTarget(save, buttonNamed('Save'));
    const previous = cached ? await handle.locate(probe, operation) : [];
    expect(previous).toHaveLength(cached ? 1 : 0);
    await page.evaluate((kind) => new Promise<void>((resolve) => {
      const frame = document.querySelector('iframe')!;
      const html = '<button>Save</button>';
      frame.addEventListener('load', () => resolve(), { once: true });
      if (kind === 'srcdoc') frame.srcdoc = html;
      else {
        frame.src = 'data:text/html,' + encodeURIComponent(html);
        frame.removeAttribute('srcdoc');
      }
    }), destination);
    const cdp = chromiumOf(handle).target(undefined).page;
    const wasRead = () => cdp.evaluateIsolated<boolean>(cdp.childFrames(cdp.mainFrame)[0]!.frameId, `{
      const button = document.querySelector('button');
      Symbol.for('e2e.locate.reads') in button || Symbol.for('e2e.observation.ref') in button;
    }`);
    expect(await handle.locate(probe, operation)).toEqual([]);
    expect(await wasRead()).toBe(false);
    expect(await handle.locate(withinFrames(['iframe'], buttonNamed('Save')), operation)).toHaveLength(1);
    expect(await wasRead()).toBe(true);
  });

  it.each(['open', 'closed'])('distinguishes same-named frames across a %s shadow root', async (mode) => {
    await page.setContent(`<iframe name="panel" srcdoc="<button>Light</button>"></iframe>
      <div></div><script>
        document.querySelector('div').attachShadow({ mode: '${mode}' }).innerHTML =
          '<iframe role="group" name="panel" srcdoc="<button>Shadow</button>"></iframe>';
      </script>`);
    const { root } = await handle.observe({}, operation);
    const light = nodeNamed(root, 'Light')!;
    const shadow = nodeNamed(root, 'Shadow')!;
    expect(await handle.locate(forObservedTarget(shadow, buttonNamed('Shadow')), operation)).toEqual([]);
    const matches = await handle.locate(forObservedTarget(light, buttonNamed('Light')), operation);
    expect(matches.map((node) => node.name)).toEqual(['Light']);
  });

  describe('in a frame the outer frame clips', () => {
    const within = (name: string): LocatorExpression => withinFrames(['#outer', '#inner'], buttonNamed(name));

    beforeAll(async () => {
      await page.setContent(CLIPPED_HOST_DOCUMENT);
      const deadline = Date.now() + 5_000;
      for (;;) {
        const found = await handle.locate(within('Gone'), operation).catch(() => []);
        if (found.length === 1) break;
        if (Date.now() >= deadline) throw new Error('timed out waiting for nested clipped frame to load');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    });

    it('clips a located box to the part the outer frame shows, as the observed tree does', async () => {
      const [located] = await handle.locate(within('Cut'), operation);
      const observed = nodeNamed((await handle.observe({}, operation)).root, 'Cut');
      expect(located!.rect).toEqual({ x: 190, y: 10, width: 10, height: 20 });
      expect(located!.rect).toEqual(observed!.rect);
      expect(located!.origin).toEqual(observed!.origin);
    });

    it('gives a located node the outer frame hides no box, as the observed tree does', async () => {
      const [located] = await handle.locate(within('Gone'), operation);
      const observed = nodeNamed((await handle.observe({}, operation)).root, 'Gone');
      expect(observed).toBeDefined();
      expect(observed!.rect).toBeUndefined();
      expect(located!.name).toBe('Gone');
      expect(located!.rect).toBeUndefined();
    });
  });

  describe('ancestor iframe stability and scrolling', () => {
    it('taps and fills controls in a sandboxed iframe that runs no script, even one a periodic animation holds still, and refuses one that keeps moving', async () => {
      const sliding = attribute('<style>@keyframes slide{to{transform:translateX(200px)}}</style><input id=sliding type=checkbox style="animation:slide 400ms linear infinite alternate">');
      const held = attribute('<style>@keyframes nudge{0%,99%,100%{transform:none}99.5%{transform:translateX(12px)}}</style><input id=held type=checkbox style="animation:nudge 600s ease-in-out infinite">');
      await page.setContent(`<iframe id="static" sandbox srcdoc="<label><input type=checkbox>Paid</label><input id=note>${held}${sliding}"></iframe>`);
      const box = withinFrames(['#static'], { kind: 'custom', type: 'selector', value: 'label input' });
      const nudged = withinFrames(['#static'], { kind: 'custom', type: 'selector', value: '#held' });
      const note = withinFrames(['#static'], { kind: 'custom', type: 'selector', value: '#note' });
      const moving = withinFrames(['#static'], { kind: 'custom', type: 'selector', value: '#sliding' });
      await expect.poll(() => handle.locate(box, operation).catch(() => [])).toHaveLength(1);
      const [unchecked] = await handle.locate(box, operation);
      await handle.perform(unchecked!.ref, { kind: 'tap' }, operation);
      const [checked] = await handle.locate(box, operation);
      expect(checked!.states?.checked).toBe(true);
      const [empty] = await handle.locate(note, operation);
      await handle.perform(empty!.ref, { kind: 'fill', value: 'Net 30', sensitive: false }, operation);
      const [filled] = await handle.locate(note, operation);
      expect(filled!.value).toBe('Net 30');
      const [still] = await handle.locate(nudged, operation);
      await handle.perform(still!.ref, { kind: 'tap' }, operation);
      const [tapped] = await handle.locate(nudged, operation);
      expect(tapped!.states?.checked).toBe(true);
      const [slider] = await handle.locate(moving, operation);
      await expect(handle.perform(slider!.ref, { kind: 'tap' }, call({ signal, timeoutMs: 1_000 }))).rejects.toThrow('still moving');
      const [untouched] = await handle.locate(moving, operation);
      expect(untouched!.states?.checked).toBe(false);
    });

    it.each([
      ['clicks', 'tap', 'onclick'],
      ['hovers', 'hover', 'onmousemove'],
    ] as const)('%s inside an ancestor iframe that never stops moving, as Playwright does', async (_, kind, handler) => {
      await page.setContent(`
        <style>@keyframes float { to { transform: translateX(72px) } }</style>
        <iframe
          id="moving"
          title="moving"
          style="width:320px;height:180px;border:0;animation:float 800ms linear infinite alternate"
          srcdoc="${attribute(`<body style="margin:0"><button id="go" style="width:240px;height:45px" ${handler}="this.textContent = 'Done'">Go</button></body>`)}"
        ></iframe>
      `);
      await expect.poll(() => handle.locate(withinFrames(['#moving'], buttonNamed('Go')), operation).catch(() => [])).toHaveLength(1);
      const [btn] = await handle.locate(withinFrames(['#moving'], buttonNamed('Go')), operation);
      await handle.perform(btn!.ref, { kind }, call({ signal, timeoutMs: 3_000 }));
      expect(await page.evaluate(() => document.querySelector<HTMLIFrameElement>('#moving')!.contentDocument!.querySelector('#go')!.textContent)).toBe('Done');
    });

    it.each([
      ['an upright', '', 'left:100px;width:70px'],
      ['a scaled', 'transform:scale(2);transform-origin:0 0;', 'left:250px;width:20px'],
      ['a zoomed', 'zoom:2;', 'left:270px;width:20px'],
    ])('does not press a host overlay that covers the click point after %s iframe moves away from it', async (_, sized, cover) => {
      const inner = '<body style="margin:0"><button id="go" style="width:240px;height:45px" onclick="this.textContent = \'Clicked\'">Go</button>'
        + '<script>document.getElementById("go").addEventListener("mousemove", () => { const cover = parent.document.getElementById("cover"); if (!cover.hidden) return; '
        + 'cover.hidden = false; parent.document.getElementById("moving").style.left = "80px"; })</script></body>';
      await page.setContent(`
        <body style="margin:0">
          <iframe id="moving" title="moving" style="position:absolute;left:20px;top:20px;width:320px;height:100px;border:0;${sized}" srcdoc="${attribute(inner)}"></iframe>
          <div id="cover" hidden onclick="this.textContent = 'Covered'" style="position:absolute;top:0;height:260px;background:red;${cover}"></div>
        </body>
      `);
      await expect.poll(() => handle.locate(withinFrames(['#moving'], buttonNamed('Go')), operation).catch(() => [])).toHaveLength(1);
      const [btn] = await handle.locate(withinFrames(['#moving'], buttonNamed('Go')), operation);
      await handle.perform(btn!.ref, { kind: 'tap' }, operation);
      expect(await page.evaluate(() => [document.querySelector('#cover')!.textContent, document.querySelector<HTMLIFrameElement>('#moving')!.contentDocument!.querySelector('#go')!.textContent])).toEqual(['', 'Clicked']);
    });

    it('scrolls an offscreen ancestor iframe into view before it waits for the target inside to turn enabled', async () => {
      await page.setContent(`
        <body style="margin:0">
          <div style="height:2000px">spacer</div>
          <iframe
            id="below"
            title="below"
            style="width:240px;height:100px;border:0"
            srcdoc="${attribute('<body style="margin:0"><button id="far" disabled style="width:120px;height:40px" onclick="this.textContent = \'Reached\'">Far</button><script>new IntersectionObserver(([entry]) => { if (entry.isIntersecting) entry.target.disabled = false; }).observe(document.querySelector(\'#far\'))</script></body>')}"
          ></iframe>
        </body>
      `);
      await expect.poll(() => handle.locate(withinFrames(['#below'], buttonNamed('Far')), operation).catch(() => [])).toHaveLength(1);
      const [btn] = await handle.locate(withinFrames(['#below'], buttonNamed('Far')), operation);
      await handle.perform(btn!.ref, { kind: 'tap' }, operation);
      expect(await page.evaluate(() => document.querySelector<HTMLIFrameElement>('#below')!.contentDocument!.querySelector('#far')!.textContent)).toBe('Reached');
    });

    it('taps the shown part of a button in a fixed iframe that sticks out past the viewport edge', async () => {
      const launcher = attribute('<body style="margin:0"><button style="height:80px;width:100%" onclick="this.textContent = \'Chat open\'">Chat</button></body>');
      await page.setContent(`
        <iframe id="below" title="below" style="position:fixed;right:20px;bottom:-90px;width:300px;height:120px;border:0" srcdoc="${launcher}"></iframe>
        <iframe id="left" title="left" style="position:fixed;left:-250px;top:20px;width:300px;height:120px;border:0" srcdoc="${launcher}"></iframe>
      `);
      for (const frame of ['#below', '#left']) {
        await expect.poll(() => handle.locate(withinFrames([frame], buttonNamed('Chat')), operation).catch(() => [])).toHaveLength(1);
        const [btn] = await handle.locate(withinFrames([frame], buttonNamed('Chat')), operation);
        await handle.perform(btn!.ref, { kind: 'tap' }, operation);
        expect(await page.evaluate((selector) => document.querySelector<HTMLIFrameElement>(selector)!.contentDocument!.querySelector('button')!.textContent, frame)).toBe('Chat open');
      }
    });

    it('taps the centre of the part of an element larger than its iframe that the page viewport shows, as Playwright does', async () => {
      const report = '<script>document.addEventListener("click", (e) => { parent.document.querySelector("output").textContent = e.target.textContent })</script>';
      const lines = Array.from({ length: 50 }, (_, i) => `<div>Line ${i + 1}</div>`).join('');
      const rows = Array.from({ length: 40 }, (_, i) => `<li>Track ${i + 1}</li>`).join('');
      const queue = '<style>body{margin:0;font:16px/40px sans-serif}ul{width:300px;height:360px;overflow:auto;margin:0;padding:0}li{width:900px;height:40px;list-style:none}'
        + 'header,footer{position:fixed;left:0;right:0;height:60px;background:#ddd}header{top:0}footer{bottom:0}</style>';
      const cases = [
        [`<h1 style="height:200px;margin:0">Edit lyrics</h1><iframe style="border:0;width:400px;height:352px" srcdoc="${attribute(`<body style="margin:0;font:16px/40px sans-serif">${lines}${report}</body>`)}"></iframe>`, { kind: 'custom', type: 'selector', value: 'body' }, 'Line 7'],
        [`<iframe style="border:0;width:640px;height:360px;margin-left:200px" srcdoc="${attribute(`${queue}<header>Queue</header><ul>${rows}</ul><footer>Now playing</footer>${report}`)}"></iframe>`, { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Track 20', exact: true } } }, 'Track 20'],
      ] as const;
      for (const [frame, inner, clicked] of cases) {
        await page.setContent(`<body style="margin:0">${frame}<output></output></body>`);
        const target = withinFrames(['iframe'], inner);
        await expect.poll(() => handle.locate(target, operation).catch(() => [])).toHaveLength(1);
        const [node] = await handle.locate(target, operation);
        await handle.perform(node!.ref, { kind: 'tap' }, operation);
        expect(await page.evaluate(() => document.querySelector('output')!.textContent)).toBe(clicked);
      }
    });

    it('keeps the in-frame point when the page-viewport aim is not a clean hit: a checkbox its label draws, a scaled frame, a centre past the frame, or an outer frame that clips it', async () => {
      const report = '<script>document.addEventListener("click", (e) => { top.document.querySelector("output").textContent += e.target.id + "@" + parent.scrollY + ";" })</script>';
      const checkbox = '<p style="margin:40px 0 0"><input type="checkbox" id="c" style="position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0)">'
        + `<span style="display:inline-block;width:200px;height:30px">Terms</span></p><label id="l" for="c">Send me updates</label>${report}`;
      const fixed = (size: string): string => attribute(`<body style="margin:0"><div id="target" style="position:fixed;left:0;top:0;${size}"></div>${report}</body>`);
      const lines = attribute(`<body style="margin:0;font:16px/48px sans-serif">${Array.from({ length: 50 }, (_, i) => `<div id="line${i + 1}">Line ${i + 1}</div>`).join('')}${report}</body>`);
      const clipping = attribute(`<body style="margin:0"><iframe style="display:block;width:400px;height:500px;border:0" srcdoc="${fixed('width:400px;height:2000px')}"></iframe><div style="height:400px"></div></body>`);
      const cases = [
        [`<iframe style="border:0;width:400px;height:200px" srcdoc="${attribute(checkbox)}"></iframe>`, ['iframe'], '#c', 'l@0;c@0;'],
        [`<iframe style="border:0;width:800px;height:1200px;transform:scale(0.5);transform-origin:0 0" srcdoc="${lines}"></iframe>`, ['iframe'], 'body', 'line13@0;'],
        [`<iframe style="position:fixed;left:-400px;top:20px;width:400px;height:200px;transform:scale(2);transform-origin:0 0;border:0" srcdoc="${fixed('width:300px;height:80px')}"></iframe>`, ['iframe'], '#target', 'target@0;'],
        [`<iframe style="position:fixed;left:0;top:-200px;width:400px;height:300px;border:0" srcdoc="${fixed('width:400px;height:2000px')}"></iframe>`, ['iframe'], '#target', 'target@0;'],
        [`<iframe style="border:0;width:400px;height:300px" srcdoc="${clipping}"></iframe>`, ['iframe', 'iframe'], '#target', 'target@0;'],
      ] as const;
      for (const [frame, frames, selector, clicked] of cases) {
        await page.setContent(`<body style="margin:0">${frame}<output></output></body>`);
        const target = withinFrames(frames, { kind: 'custom', type: 'selector', value: selector });
        await expect.poll(() => handle.locate(target, operation).catch(() => [])).toHaveLength(1);
        const [node] = await handle.locate(target, operation);
        await handle.perform(node!.ref, { kind: 'tap' }, operation);
        expect(await page.evaluate(() => document.querySelector('output')!.textContent)).toBe(clicked);
      }
    });

    it('scrolls inside an iframe to move the target out from under a fixed header of the host page before tapping it', async () => {
      await page.setContent(`
        <body style="margin:0">
          <header style="position:fixed;inset:0 0 auto;height:80px;background:silver">Shop</header>
          <iframe id="shop" title="shop" style="margin-top:20px;height:400px" srcdoc="${attribute('<body style="height:1200px"><button style="margin-top:500px" onclick="this.textContent = \'Ordered\'">Buy</button><script>scrollTo(0, 500)</script></body>')}"></iframe>
        </body>
      `);
      await expect.poll(() => handle.locate(withinFrames(['#shop'], buttonNamed('Buy')), operation).catch(() => [])).toHaveLength(1);
      await expect.poll(() => page.evaluate(() => document.querySelector<HTMLIFrameElement>('#shop')!.contentWindow!.scrollY)).toBe(500);
      const [btn] = await handle.locate(withinFrames(['#shop'], buttonNamed('Buy')), operation);
      await handle.perform(btn!.ref, { kind: 'tap' }, operation);
      expect(await page.evaluate(() => document.querySelector<HTMLIFrameElement>('#shop')!.contentDocument!.querySelector('button')!.textContent)).toBe('Ordered');
    });

    it('scrolls the panel that clips a tall iframe to the target before tapping inside it', async () => {
      await page.setContent(`
        <div id="panel" style="overflow:auto;height:230px;width:420px">
          <iframe id="tall" title="tall" style="height:2100px;width:400px" srcdoc="${attribute('<button style="margin-top:1350px" onclick="this.textContent = \'Reached\'">Deep</button>')}"></iframe>
        </div>
      `);
      await expect.poll(() => handle.locate(withinFrames(['#tall'], buttonNamed('Deep')), operation).catch(() => [])).toHaveLength(1);
      const [btn] = await handle.locate(withinFrames(['#tall'], buttonNamed('Deep')), operation);
      await handle.perform(btn!.ref, { kind: 'tap' }, operation);
      expect(await page.evaluate(() => document.querySelector<HTMLIFrameElement>('#tall')!.contentDocument!.querySelector('button')!.textContent)).toBe('Reached');
    });
  });
});

it('taps a button inside nested cross-site iframes at deviceScaleFactor 2 when only the full Chromium build is installed', async () => {
  const server = createServer((request, response) => {
    const port = request.socket.localPort;
    const pages: Readonly<Record<string, string>> = {
      '/': `<script>window.clicked = []; addEventListener('message', (event) => clicked.push(event.data))</script><iframe style="position:absolute;left:40px;top:60px;border:0;width:600px;height:450px" src="http://localhost:${port}/middle"></iframe>`,
      '/middle': `<iframe style="position:absolute;left:40px;top:60px;border:0;width:500px;height:370px" src="http://127.0.0.1:${port}/inner"></iframe>`,
      '/inner': '<button style="position:absolute;left:100px;top:80px;width:60px;height:20px" onclick="top.postMessage(this.textContent, `*`)">Go</button>',
    };
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><style>body{margin:0}</style>${pages[request.url ?? '/'] ?? ''}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no port');

  const { runnableExecutable } = install;
  using shell = vi.spyOn(install, 'runnableExecutable').mockImplementation((name, env) => runnableExecutable(name, env, true));
  await using prepared = prepare(web({ app: { url: `http://127.0.0.1:${address.port}` }, deviceScaleFactor: 2 }));
  await using session = await launch(prepared);
  expect(shell).toHaveBeenCalledWith('chromium', process.env, false);
  await session.screen.navigate('/');
  await session.screen.frameLocator('iframe').frameLocator('iframe').getByRole('button', 'Go').tap({ timeout: 10_000 });
  await expect.poll(() => session.screen.evaluate<string[]>('window.clicked')).toEqual(['Go']);
});
