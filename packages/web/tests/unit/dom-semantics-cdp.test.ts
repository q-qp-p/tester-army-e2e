import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchChromium, type LaunchedChromium } from '../../src/chromium/launch.ts';
import { locate } from '../../src/chromium/locate.ts';
import { CdpPage } from '../../src/chromium/page.ts';
import { CdpRefRegistry, type ReadSettings } from '../../src/chromium/read.ts';
import { selectorNode } from '../helpers/locators.ts';

describe('DOM semantics in-page reader under direct Chromium', () => {
  let server: Server;
  let origin: string;
  let browser: LaunchedChromium;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><body><p>Plain</p></body>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await launchChromium({ headed: false, chromiumSandbox: false, timeoutMs: 20_000 });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    server?.close();
  });

  async function tab(): Promise<CdpPage> {
    const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
    const own = await CdpPage.attach({
      connection: browser.connection,
      targetId,
      viewport: { width: 800, height: 600 },
    });
    await own.navigate(origin, { waitUntil: 'load', timeoutMs: 10_000 });
    return own;
  }

  it('scales border insets by effective CSS zoom, transform scale, skew, and 180deg rotate when computing semantic origin', async () => {
    const own = await tab();
    try {
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      for (const css of ['zoom:2', 'transform:scale(2)', 'scale:2', 'zoom:1.5;transform:scale(2)']) {
        await own.evaluateMainWorld(
          own.mainFrame,
          `document.body.innerHTML = '<svg id="z" width="160" height="80" style="display:block;border:12px solid blue;transform-origin:top left;${css}"><rect width="160" height="80"/></svg>'`,
        );
        const { nodes } = await locate(own, selectorNode('#z'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
        const inner = await own.evaluateMainWorld<[number, number]>(own.mainFrame, `(() => { const r = document.querySelector('#z rect').getBoundingClientRect(); return [r.x, r.y]; })()`);
        expect(nodes[0]?.origin, css).toEqual({ x: inner[0], y: inner[1] });
      }
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div id="sk" style="width:100px;height:100px;border-left:20px solid blue;transform:skewX(45deg);transform-origin:top left"></div>'`,
      );
      const { nodes: skewed } = await locate(own, selectorNode('#sk'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const skRect = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.querySelector('#sk').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(skewed[0]?.origin).toEqual({ x: skRect.x + 20, y: skRect.y });

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<span style="display:inline;transform:scale(3)"><button id="inl" style="border:10px solid blue;padding:0">Inline</button></span><button id="neg" style="margin-left:150px;border-left:5px solid blue;border-right:15px solid red;border-top:8px solid green;padding:0;scale:-2 2"><span id="neg-in" style="display:block;width:40px;height:20px"></span></button>'`,
      );
      const { nodes: inlNodes } = await locate(own, selectorNode('#inl'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const inlRect = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.querySelector('#inl').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(inlNodes[0]?.origin).toEqual({ x: inlRect.x + 10, y: inlRect.y + 10 });

      const { nodes: negNodes } = await locate(own, selectorNode('#neg'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const negInner = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.querySelector('#neg-in').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(negNodes[0]?.origin).toEqual({ x: negInner.x, y: negInner.y });

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<main style="display:contents;scale:3"><button id="cnt" style="border:10px solid blue;padding:0">Contents</button></main><div id="rot" style="margin-top:20px;width:60px;height:40px;border-left:5px solid;border-right:15px solid;border-top:3px solid;border-bottom:11px solid;rotate:180deg;scale:-1 -1"><span id="rot-in" style="display:block;width:10px;height:10px"></span></div>'`,
      );
      const { nodes: cntNodes } = await locate(own, selectorNode('#cnt'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const cntRect = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.querySelector('#cnt').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(cntNodes[0]?.origin).toEqual({ x: cntRect.x + 10, y: cntRect.y + 10 });

      const { nodes: rotNodes } = await locate(own, selectorNode('#rot'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const rotInner = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.querySelector('#rot-in').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(rotNodes[0]?.origin).toEqual({ x: rotInner.x, y: rotInner.y });

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div style="margin:120px;transform:rotate(90deg);transform-origin:top left"><div id="rot90" style="width:60px;height:40px;border-left:10px solid;border-right:10px solid;border-top:20px solid;border-bottom:20px solid;transform:scale(2,0.5);transform-origin:top left"><span id="rot90-in" style="display:block;width:60px;height:40px"></span></div></div>'`,
      );
      const { nodes: rot90Nodes } = await locate(own, selectorNode('#rot90'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const rot90Inner = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.querySelector('#rot90-in').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(rot90Nodes[0]?.origin?.x).toBeCloseTo(rot90Inner.x, 2);
      expect(rot90Nodes[0]?.origin?.y).toBeCloseTo(rot90Inner.y, 2);

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<div id="ry" style="width:60px;height:30px;border-left:4px solid blue;border-right:16px solid red;border-top:6px solid green;rotate:y 180deg"><span id="ry-in" style="display:block;width:60px;height:30px"></span></div><div id="sz" style="width:60px;height:30px;border-left:10px solid blue;border-top:8px solid green;scale:2 0;transform-origin:top left"></div>'`,
      );
      const { nodes: ryNodes } = await locate(own, selectorNode('#ry'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const ryInner = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.querySelector('#ry-in').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(ryNodes[0]?.origin).toBeDefined();
      expect(ryNodes[0]!.origin!.x).toBeCloseTo(ryInner.x, 3);
      expect(ryNodes[0]!.origin!.y).toBeCloseTo(ryInner.y, 3);
      const { nodes: szNodes } = await locate(own, selectorNode('#sz'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const szRect = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.querySelector('#sz').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(szNodes[0]?.origin).toEqual({ x: szRect.x + 20, y: szRect.y });

      const deep: readonly [string, string][] = [
        ['off-axis rotate3d', '<div id="t" style="margin:60px;width:80px;height:40px;border:10px solid;zoom:2;scale:.5;rotate:1 1 0 60deg"><span id="t-in" style="display:block;width:80px;height:40px"></span></div>'],
        ['preserve-3d', '<div style="margin:60px;transform-style:preserve-3d;rotate:y 60deg"><div id="t" style="width:80px;height:40px;border:10px solid;rotate:y -60deg"><span id="t-in" style="display:block;width:80px;height:40px"></span></div></div>'],
        ['perspective', '<div id="t" style="margin:60px;width:80px;height:40px;border:5px solid;transform-origin:40px 20px 100px;transform:perspective(500px) translateZ(150px)"><span id="t-in" style="display:block;width:80px;height:40px"></span></div>'],
        ['ruby', '<p style="margin:60px"><ruby id="t" style="border-left:5px solid;transform:scale(2)"><span id="t-in">text</span></ruby></p>'],
      ];
      for (const [label, html] of deep) {
        await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = ${JSON.stringify(html)}`);
        const { nodes } = await locate(own, selectorNode('#t'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
        const inner = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.getElementById('t-in').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
        expect(nodes[0]?.origin, label).toBeDefined();
        expect(nodes[0]!.origin!.x, `${label} x`).toBeCloseTo(inner.x, 3);
        expect(nodes[0]!.origin!.y, `${label} y`).toBeCloseTo(inner.y, 3);
      }
    } finally {
      await own.close();
    }
  });

  it('stops ancestor transform accumulation at top-layer boundaries and preserves SVG group transforms', async () => {
    const own = await tab();
    try {
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML =
            '<div style="transform:scale(2);transform-origin:top left">'
            + '<dialog id="dlg" style="border:10px solid blue;padding:0;margin:0"><div id="dlg-in" style="width:60px;height:30px">Modal</div></dialog>'
            + '<div id="pop" popover="manual" style="border:10px solid green;padding:0;margin:0;transform:scale(0.5);transform-origin:top left"><div id="pop-in" style="width:60px;height:30px">Popover</div></div>'
            + '</div>';
          document.getElementById('dlg').showModal();
          document.getElementById('pop').showPopover();
        })()`,
      );
      const { nodes: dlgNodes } = await locate(own, selectorNode('#dlg'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const dlgInner = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.getElementById('dlg-in').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(dlgNodes[0]?.origin).toEqual(dlgInner);

      const { nodes: popNodes } = await locate(own, selectorNode('#pop'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const popInner = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.getElementById('pop-in').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(popNodes[0]?.origin).toEqual(popInner);

      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<svg width="300" height="200"><g style="transform:scale(2);transform-origin:top left"><foreignObject x="0" y="0" width="120" height="80"><div id="fo" xmlns="http://www.w3.org/1999/xhtml" style="border:10px solid red;width:40px;height:20px"><span id="fo-in" style="display:block;width:20px;height:10px"></span></div></foreignObject></g></svg>'`,
      );
      const { nodes: foNodes } = await locate(own, selectorNode('#fo'), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
      const foInner = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.getElementById('fo-in').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      expect(foNodes[0]?.origin).toEqual(foInner);

      const svgCases: readonly [string, string, string][] = [
        ['viewBox cancels g scale', '<svg width="100" height="100" viewBox="0 0 200 200"><g style="transform:scale(2);transform-origin:top left"><foreignObject x="0" y="0" width="100" height="100"><div id="t" xmlns="http://www.w3.org/1999/xhtml" style="border:10px solid red;width:40px;height:20px"><span id="t-in" style="display:block;width:20px;height:10px"></span></div></foreignObject></g></svg>', '#t'],
        ['viewBox alone', '<svg width="100" height="100" viewBox="0 0 200 200"><foreignObject x="0" y="0" width="100" height="100"><div id="t" xmlns="http://www.w3.org/1999/xhtml" style="border:10px solid red;width:40px;height:20px"><span id="t-in" style="display:block;width:20px;height:10px"></span></div></foreignObject></svg>', '#t'],
        ['outer svg own border', '<svg id="t" width="100" height="100" viewBox="0 0 200 200" style="display:block;border:10px solid blue"><rect id="t-in" x="0" y="0" width="200" height="200"/></svg>', '#t'],
        ['svg directly under foreignObject', '<svg width="300" height="200"><foreignObject x="0" y="0" width="200" height="200"><svg id="t" width="100" height="100" viewBox="0 0 200 200" style="display:block;border:10px solid blue"><rect id="t-in" x="0" y="0" width="200" height="200"/></svg></foreignObject></svg>', '#t'],
        ['zoom + viewBox + g scale', '<div style="zoom:2"><svg width="100" height="100" viewBox="0 0 200 200"><g style="transform:scale(2);transform-origin:top left"><foreignObject x="0" y="0" width="100" height="100"><div id="t" xmlns="http://www.w3.org/1999/xhtml" style="border:10px solid red;width:40px;height:20px"><span id="t-in" style="display:block;width:20px;height:10px"></span></div></foreignObject></g></svg></div>', '#t'],
        ['svg transform attr + html ancestor scale', '<div style="transform:scale(2);transform-origin:top left"><svg width="100" height="100" viewBox="0 0 200 200"><g transform="scale(3)"><foreignObject x="0" y="0" width="60" height="60"><div id="t" xmlns="http://www.w3.org/1999/xhtml" style="border:10px solid red;width:20px;height:10px"><span id="t-in" style="display:block;width:10px;height:5px"></span></div></foreignObject></g></svg></div>', '#t'],
      ];
      for (const [label, html, sel] of svgCases) {
        await own.evaluateMainWorld(own.mainFrame, `document.body.innerHTML = ${JSON.stringify(html)}`);
        const { nodes } = await locate(own, selectorNode(sel), { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal });
        const inner = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = document.getElementById('t-in').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
        expect(nodes[0]?.origin, label).toBeDefined();
        expect(nodes[0]!.origin!.x, `${label} x`).toBeCloseTo(inner.x, 3);
        expect(nodes[0]!.origin!.y, `${label} y`).toBeCloseTo(inner.y, 3);
      }
    } finally {
      await own.close();
    }
  });

  it('reads semantics on forms whose named inputs shadow DOM properties', async () => {
    const own = await tab();
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `document.body.innerHTML = '<form id="sf" aria-label="Shadowed" style="zoom:2;border:10px solid blue"><input name="getAttribute"><input name="hasAttribute"><input name="getBoundingClientRect"><input name="getClientRects"><input name="currentCSSZoom"><input name="parentElement"><input name="shadowRoot"><input name="assignedSlot"><input name="textContent"><input name="ownerDocument"><input name="getAnimations"><input name="nextElementSibling"><input name="firstElementChild"><input name="firstElementChild"><input name="firstChild"><input name="firstChild"><input name="childNodes"><input name="closest"><input name="attributes"><input name="isContentEditable"><input type="password" value="secret"><input type="text" value="plain"><button type="button" id="go" data-testid="go">Go</button></form><form id="sf2"><input name="childNodes"><input name="closest">Loose text</form><form id="sf3" style="display:contents" aria-label="Contents form"><input name="getClientRects"><span>Inside</span></form><div aria-labelledby="sf2" data-testid="ref"></div><button id="after" data-testid="after">After form</button>'`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const byForm = {
        kind: 'query' as const,
        query: { kind: 'role' as const, value: { kind: 'string' as const, value: 'form', exact: true }, name: { kind: 'string' as const, value: 'Shadowed', exact: true } },
      };
      const byContentsForm = {
        kind: 'query' as const,
        query: { kind: 'role' as const, value: { kind: 'string' as const, value: 'form', exact: true }, name: { kind: 'string' as const, value: 'Contents form', exact: true } },
      };
      const byBtn = {
        kind: 'query' as const,
        query: { kind: 'role' as const, value: { kind: 'string' as const, value: 'button', exact: true }, name: { kind: 'string' as const, value: 'Go', exact: true } },
      };
      const byAfter = {
        kind: 'query' as const,
        query: { kind: 'role' as const, value: { kind: 'string' as const, value: 'button', exact: true }, name: { kind: 'string' as const, value: 'After form', exact: true } },
      };
      const forms = (await locate(own, byForm, { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes;
      expect(forms).toHaveLength(1);
      expect(forms[0]).toMatchObject({ role: 'form', attributes: { id: 'sf' } });
      const sfRect = await own.evaluateMainWorld<{ x: number; y: number }>(own.mainFrame, `(() => { const r = Element.prototype.getBoundingClientRect.call(document.getElementById('sf')); return { x: r.x, y: r.y }; })()`);
      expect(forms[0]?.origin).toEqual({ x: sfRect.x + 20, y: sfRect.y + 20 });
      expect((await locate(own, byContentsForm, { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes).toHaveLength(1);
      expect((await locate(own, byBtn, { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes).toHaveLength(1);
      for (const [text, testId] of [['Go', 'go'], ['After form', 'after']] as const) {
        const { nodes } = await locate(
          own,
          { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: text, exact: true } } },
          { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal },
        );
        expect(nodes.map((node) => node.testId)).toEqual([testId]);
      }
      expect((await locate(own, byAfter, { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes).toHaveLength(1);
      expect((await locate(own, { kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'ref', exact: true } } }, { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0]?.name).toBe('Loose text');
    } finally {
      await own.close();
    }
  });

  it('reads control values and checked state through native accessors, not ones the page defines on the element', async () => {
    const own = await tab();
    try {
      await own.evaluateMainWorld(
        own.mainFrame,
        `(() => {
          document.body.innerHTML = '<input data-testid="phone" value="(555) 123-4567"><select data-testid="plan"><option value="basic">Basic</option><option value="pro" selected>Pro</option></select><input type="checkbox" data-testid="all">';
          const phone = document.querySelector('[data-testid=phone]');
          const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
          Object.defineProperty(phone, 'value', { configurable: true, get() { return native.get.call(this).replace(/\\D/g, ''); } });
          Object.defineProperty(document.querySelector('[data-testid=plan]'), 'value', { configurable: true, get() { return 'page'; } });
          Object.defineProperty(document.querySelector('[data-testid=all]'), 'checked', { configurable: true, get() { return true; } });
        })()`,
      );
      const reg = new CdpRefRegistry();
      const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: true };
      const read = async (testId: string) =>
        (await locate(own, { kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: testId, exact: true } } }, { registry: reg, settings, deadline: Date.now() + 5_000, signal: new AbortController().signal })).nodes[0];
      expect((await read('phone'))?.value).toBe('(555) 123-4567');
      expect((await read('plan'))?.value).toBe('pro');
      expect((await read('all'))?.states?.['checked']).toBe(false);
    } finally {
      await own.close();
    }
  });
});
