import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDomPage, testIdSelector, type DomPage } from '../helpers/dom-page.ts';
import { installedExecutable } from '../../src/install.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage();
});

afterAll(async () => {
  await page?.close();
});

async function isHidden(selector: string): Promise<boolean> {
  return (await page.readNode(selector)).states.hidden;
}

const PAGE = `
  <svg id="svg-hidden" width="40" height="40" style="visibility:hidden"><rect width="40" height="40"></rect></svg>
  <svg id="svg-shown" width="40" height="40" role="img" aria-label="Logo"><rect width="40" height="40"></rect></svg>
  <div id="zero" style="width:0;height:0;overflow:hidden"><button>Clipped</button></div>
  <div id="sized" style="width:40px;height:40px;overflow:hidden"><button>Shown</button></div>
  <details id="closed"><summary>More</summary><button id="in-closed">Inside closed</button></details>
  <details id="open" open><summary>More</summary><button id="in-open">Inside open</button></details>
  <details><summary>Outer</summary><details id="nested" open><summary>Inner</summary><button id="in-nested">Nested</button></details></details>
  <div id="contents-empty" style="display:contents"></div>
  <div id="contents-hidden-child" style="display:contents"><span style="display:none">gone</span></div>
  <div id="contents-painted" style="display:contents"><button>Painted</button></div>
  <div id="contents-text" style="display:contents">bare text</div>
  <div id="contents-hidden-text" style="display:contents;visibility:hidden">Invisible text</div>
  <div id="contents-hidden-element" style="display:contents;visibility:hidden"><span>hidden span</span></div>
  <div id="contents-shown-child" style="display:contents;visibility:hidden"><span style="visibility:visible">shown span</span></div>
  <details><summary>FAQ</summary><span id="contents-in-closed" style="display:contents">The answer is 42</span></details>
  <div id="spinner" aria-hidden="true" style="width:40px;height:40px;background:#888">spinning</div>
  <div aria-hidden="true"><button id="under-aria-hidden">Decorative</button></div>
  <div id="skipping" style="content-visibility:hidden;width:50px;height:50px"><button id="skipped">Skipped</button></div>
  <skip-host id="skipping-host" style="content-visibility:hidden;display:block;width:50px;height:50px"><button id="skipped-slotted">Slotted</button></skip-host>
  <div id="vis-parent" style="visibility:hidden"><button id="vis-child" style="visibility:visible">Shown child</button></div>
  <label><input id="shrunk-checkbox" type="checkbox" style="opacity:0;width:0;height:0;margin:0;position:absolute">Agree</label>
  <script>
    customElements.define('skip-host', class extends HTMLElement {
      connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<div><slot></slot></div>'; }
    });
  </script>
`;

describe('visibility', () => {
  beforeAll(async () => {
    await page.setContent(PAGE);
  });

  it.each([
    ['an SVG with visibility: hidden', '#svg-hidden', true],
    ['a shown SVG', '#svg-shown', false],
    ['a zero-size box with clipped content', '#zero', true],
    ['the button clipped inside a zero-size box, which keeps a box of its own', '#zero button', false],
    ['a sized box', '#sized', false],
    ['a button inside closed details', '#in-closed', true],
    ['the summary of closed details', '#closed summary', false],
    ['a button inside open details', '#in-open', false],
    ['open details nested in the body of closed details', '#nested', true],
    ['the summary of details nested in closed details', '#nested summary', true],
    ['a button inside open details nested in closed details', '#in-nested', true],
    ['an empty display: contents element', '#contents-empty', true],
    ['a display: contents element whose only child is hidden', '#contents-hidden-child', true],
    ['a display: contents element with a painted child', '#contents-painted', false],
    ['a display: contents element with bare text', '#contents-text', false],
    ['bare text in a hidden display: contents element', '#contents-hidden-text', true],
    ['a hidden display: contents element whose child inherits it', '#contents-hidden-element', true],
    ['a hidden display: contents element whose child is visible again', '#contents-shown-child', false],
    ['a display: contents element with bare text in the body of closed details', '#contents-in-closed', true],
    ['an aria-hidden spinner that paints', '#spinner', false],
    ['a button under an aria-hidden container', '#under-aria-hidden', false],
    ['a content-visibility: hidden element, which keeps its box', '#skipping', false],
    ['a button content-visibility: hidden skips', '#skipped', true],
    ['a button slotted under a content-visibility: hidden host', '#skipped-slotted', true],
    ['a visibility: hidden parent', '#vis-parent', true],
    ['a child that sets visibility: visible under a hidden parent', '#vis-child', false],
    ['a checkbox its label draws over no box, which the observation still lists', '#shrunk-checkbox', true],
  ])('%s', async (_case, selector, hidden) => {
    expect(await isHidden(selector)).toBe(hidden);
  });
});

describe('the text of a visibility: hidden element', () => {
  it('is what a visible descendant shows, as innerText reads it, and the DOM text when nothing in it shows or it is not rendered', async () => {
    await page.setContent(`
      <div id="kpi" style="visibility:hidden">$3150 <span style="visibility:visible">Pending</span></div>
      <p id="veiled" style="visibility:hidden">Saved<script>void 0</script></p>
      <div id="unrendered" hidden style="visibility:hidden">Shipping help. <noscript>Enable JavaScript to track your order.</noscript></div>
      <form id="named" style="visibility:hidden">Saved<input type="hidden" name="innerText"></form>
    `);
    const textOf = async (selector: string) => (await page.readNode(selector)).text;
    expect(await textOf('#kpi')).toBe('Pending');
    expect(await textOf('#veiled')).toBe('Saved');
    expect(await textOf('#unrendered')).toBe('Shipping help. Enable JavaScript to track your order.');
    expect(await textOf('#named')).toBe('Saved');
  });
});

describe('a display: contents element around a slot', () => {
  it('is shown when a node assigned to the slot is', async () => {
    await page.setContent(`
      <x-tools id="tools"><button>Invite</button></x-tools>
      <script>
        document.getElementById('tools').attachShadow({ mode: 'open' }).innerHTML = '<div id="toolbar" role="toolbar" aria-label="Actions" style="display:contents"><slot></slot></div>';
      </script>
    `);
    expect(await isHidden('#toolbar')).toBe(false);
    expect((await page.nodes()).map((node) => [node.role, node.name])).toContainEqual(['toolbar', 'Actions']);
  });

  it('keeps a slot\'s fallback text hidden while content is assigned to the slot', async () => {
    await page.setContent(`
      <x-list id="inline"><span>Apples</span></x-list>
      <x-list id="block"><div>Pears</div></x-list>
      <x-list id="empty"></x-list>
      <script>
        for (const host of document.querySelectorAll('x-list')) host.attachShadow({ mode: 'open' }).innerHTML = '<p><slot>No items yet</slot></p>';
      </script>
    `);
    expect(await isHidden('#inline slot')).toBe(true);
    expect(await isHidden('#empty slot')).toBe(false);
    expect((await page.nodes()).filter((node) => node.role === undefined).map((node) => node.text)).toEqual(['Apples', 'Pears', 'No items yet']);
  });
});

describe('the bounding box', () => {
  async function boxOf(selector: string) {
    return { reader: (await page.readNode(selector)).rect, chrome: await page.borderBox(selector) };
  }

  it.each([
    ['display: none', '<div id="box" style="display:none">gone</div>', null],
    ['under a display: none ancestor', '<div style="display:none"><span id="box">gone</span></div>', null],
    ['an empty display: contents element', '<div id="box" style="display:contents"></div>', null],
    ['display: contents around text', '<div id="box" style="display:contents">text</div>', null],
    ['visibility: hidden, which keeps its box', '<div id="box" style="visibility:hidden;width:30px;height:20px"></div>', { width: 30, height: 20 }],
    ['a zero-size box', '<div id="box" style="width:0;height:0"></div>', { width: 0, height: 0 }],
  ])('%s', async (_case, html, size) => {
    await page.setContent(`<body style="margin:0">${html}</body>`);
    const { reader, chrome } = await boxOf('#box');
    expect(reader).toEqual(chrome);
    expect(reader === null ? null : { width: reader.width, height: reader.height }).toEqual(size);
  });

  it.each([
    ['a horizontal line, with its stroke and round caps', '<line id="box" x1="20" x2="240" y1="70" y2="70" stroke="teal" stroke-width="12" stroke-linecap="round"/>', { width: 232, height: 12 }],
    ['a line with square caps', '<line id="box" x1="20" x2="240" y1="70" y2="70" stroke="teal" stroke-width="12" stroke-linecap="square"/>', { width: 236.97, height: 16.97 }],
    ['a path with miter joins', '<path id="box" d="M10 10 L60 60 L110 10" fill="none" stroke="red" stroke-width="10"/>', { width: 140, height: 90 }],
    ['a single-segment path, which has no joins', '<path id="box" d="M20 70 H240" stroke="red" stroke-width="12"/>', { width: 232, height: 12 }],
    ['a rotated line', '<g transform="rotate(30 60 60)"><line id="box" x1="20" x2="100" y1="60" y2="60" stroke="teal" stroke-width="10"/></g>', { width: 82.94, height: 53.66 }],
    ['a non-scaling stroke in a scaled page', '<g transform="scale(3)"><line id="box" x1="10" x2="60" y1="20" y2="20" stroke="teal" stroke-width="4" vector-effect="non-scaling-stroke"/></g>', { width: 154, height: 4 }],
    ['a stroke width in percent', '<line id="box" x1="20" x2="240" y1="70" y2="70" stroke="teal" stroke-width="5%"/>', { width: 232.75, height: 12.75 }],
    ['a stroke width that mixes units in calc()', '<line id="box" x1="20" x2="240" y1="70" y2="70" stroke="teal" stroke-width="calc(2px + 2%)"/>', { width: 227.1, height: 7.1 }],
    ['a stroke width in percent of an SVG that CSS resizes', '<svg width="200" height="100" style="width:400px;height:200px"><line id="box" x1="20" x2="200" y1="60" y2="60" stroke="teal" stroke-width="10%"/></svg>', { width: 211.62, height: 31.62 }],
    ['a stroked rect with no height, which Chromium does not paint', '<rect id="box" x="30" y="40" width="20" height="0" stroke="teal" stroke-width="1"/>', { width: 0, height: 0 }],
    ['a stroked path with no data', '<path id="box" stroke="red" stroke-width="12"/>', { width: 0, height: 0 }],
    ['a moveto-only path, which Chromium grows by the miter limit', '<path id="box" d="M30,40" stroke="red" stroke-width="12"/>', { width: 48, height: 48 }],
    ['a single-segment path from CSS d', '<path id="box" style="d: path(\'M20 70 H240\')" stroke="red" stroke-width="12"/>', { width: 232, height: 12 }],
    ['a diagonal non-scaling stroke under a rotation, measured on the rotated line', '<g transform="translate(60 20) rotate(45)"><line id="box" x1="0" y1="0" x2="100" y2="100" stroke="teal" stroke-width="10" vector-effect="non-scaling-stroke"/></g>', { width: 161.42, height: 161.42 }],
    ['a curved non-scaling stroke under a rotation, measured on its control points', '<g transform="translate(60 20) rotate(30)"><path id="box" d="M0 0 c0 100 100 100 100 0" fill="none" stroke="teal" stroke-width="10" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></g>', { width: 273.56, height: 273.56 }],
    ['a rotated elliptical arc with a non-scaling stroke, measured on its conic control points', '<path id="box" d="M10 130 A110 90 0 0 1 200 130" fill="none" stroke="teal" stroke-width="10" vector-effect="non-scaling-stroke" transform="rotate(-30 100 100)"/>', { width: 380.2, height: 380 }],
    ['a one-third circle with a non-scaling stroke, drawn as one conic', '<g transform="translate(150 100) rotate(30)"><path id="box" d="M50 0 A50 50 0 0 1 -25 43.30127" fill="none" stroke="teal" stroke-width="5" vector-effect="non-scaling-stroke"/></g>', { width: 188.87, height: 187.32 }],
    ['a non-scaling stroke under a root viewBox', '<svg width="300" height="200" viewBox="0 0 150 100"><line id="box" x1="10" x2="140" y1="50" y2="50" stroke="teal" stroke-width="8" vector-effect="non-scaling-stroke"/></svg>', { width: 268, height: 8 }],
    ['a stroked rect under a CSS perspective', '<svg width="400" height="200" style="transform:perspective(400px) rotateY(45deg)"><rect id="box" x="20" y="30" width="100" height="140" stroke="teal" stroke-width="8"/></svg>', { width: 130.75, height: 219.35 }],
    ['a stroked rect moved toward a CSS perspective', '<svg width="400" height="200" style="transform:perspective(400px) translateZ(100px)"><rect id="box" x="20" y="30" width="100" height="140" stroke="teal" stroke-width="8"/></svg>', { width: 144, height: 197.33 }],
  ])('of an SVG shape: %s', async (_case, shape, size) => {
    await page.setContent(`<body style="margin:8px"><div style="zoom:2">${shape.startsWith('<svg') ? shape : `<svg width="300" height="200">${shape}</svg>`}</div></body>`);
    const { reader, chrome } = await boxOf('#box');
    for (const key of ['x', 'y', 'width', 'height'] as const) expect(reader![key], key).toBeCloseTo(chrome![key], 1);
    expect(reader!.width / 2).toBeCloseTo(size.width, 1);
    expect(reader!.height / 2).toBeCloseTo(size.height, 1);
  });

  it('of an SVG shape: a non-scaling polyline measured on the points an animation sets', async () => {
    await page.setContent('<body style="margin:0"><svg width="200" height="100"><polyline id="box" points="20,90 120,80" fill="none" stroke="teal" stroke-width="4" vector-effect="non-scaling-stroke"><set attributeName="points" to="20,90 60,60 120,80 180,40" begin="0s"/></polyline></svg></body>');
    await expect.poll(() => page.evaluate(() => document.querySelector<SVGPolylineElement>('#box')!.animatedPoints.numberOfItems)).toBe(4);
    const { reader, chrome } = await boxOf('#box');
    expect(reader).toEqual({ x: 12, y: 32, width: 176, height: 66 });
    expect(reader).toEqual(chrome);
  });

  it('of an SVG shape: a stroked line under a preserve-3d parent, in a Chromium without getBoxQuads', async () => {
    await page.setContent('<body style="margin:8px"><div style="transform-style:preserve-3d"><svg width="300" height="200"><line id="box" x1="20" x2="240" y1="70" y2="70" stroke="teal" stroke-width="10"/></svg></div></body>');
    const cdp = page.handle.target(undefined).page;
    const inEngine = async (source: string): Promise<unknown> => (await cdp.callFunction(cdp.mainFrame, source, [])).value;
    await inEngine('function () { Element.savedBoxQuads = Object.getOwnPropertyDescriptor(Element.prototype, "getBoxQuads"); delete Element.prototype.getBoxQuads; }');
    try {
      expect(await inEngine('function () { return typeof Element.prototype.getBoxQuads; }')).toBe('undefined');
      const { reader, chrome } = await boxOf('#box');
      expect(reader).toEqual({ x: 23, y: 73, width: 230, height: 10 });
      expect(reader).toEqual(chrome);
    } finally {
      await inEngine('function () { if (Element.savedBoxQuads !== undefined) Object.defineProperty(Element.prototype, "getBoxQuads", Element.savedBoxQuads); }');
    }
  });

  it('of an SVG shape: a stroked line under display: none', async () => {
    await page.setContent('<body style="margin:8px"><div style="zoom:2"><svg width="300" height="200"><g style="display:none"><line id="box" x1="20" x2="240" y1="70" y2="70" stroke="teal" stroke-width="12"/></g></svg></div></body>');
    expect((await boxOf('#box')).reader).toBeNull();
  });
});

describe.each([
  { browser: 'firefox', installed: await installedExecutable('firefox', process.env, false) !== false },
  { browser: 'webkit', installed: await installedExecutable('webkit', process.env, false) !== false },
] as const)('the bounding box in $browser', ({ browser, installed }) => {
  it.skipIf(!installed)('of an SVG arc with a non-scaling stroke follows the curve, not its control points', async () => {
    const own = await openDomPage({ browser });
    try {
      await own.setContent('<body style="margin:0"><svg width="200" height="200"><path id="box" d="M100 40 A60 60 0 1 1 48.038 130" fill="none" stroke="teal" stroke-width="8" vector-effect="non-scaling-stroke"/></svg></body>');
      const { rect } = await own.readNode('#box');
      expect([rect!.x, rect!.y, rect!.width, rect!.height].map(Math.round)).toEqual([32, 24, 144, 152]);
    } finally {
      await own.close();
    }
  });

  it.skipIf(!installed)('of a stroked SVG shape under CSS zoom covers the zoomed stroke', async () => {
    const own = await openDomPage({ browser });
    try {
      await own.setContent('<body style="margin:0"><div style="zoom:2;padding-left:10px"><svg width="200" height="100" style="display:block"><g transform="translate(10 5)"><rect id="box" x="40" y="25" width="40" height="20" stroke="black" stroke-width="4"/></g></svg></div></body>');
      const { rect } = await own.readNode('#box');
      expect([rect!.x, rect!.y, rect!.width, rect!.height].map(Math.round)).toEqual([116, 56, 88, 48]);
    } finally {
      await own.close();
    }
  });
});

describe('the tree walk through a box with no size', () => {
  it('lists the fixed controls under a zero-height page and wrapper, and neither the wrapper nor the root as hidden', async () => {
    await page.setContent(`
      <nav aria-label="Floating" data-testid="wrapper">
        <button style="position:fixed;left:0;top:0;width:100px;height:30px">Reset</button>
      </nav>
    `);
    const nodes = await page.nodes();
    expect(nodes[0]!.states?.hidden).toBeUndefined();
    expect(nodes.find((node) => node.role === 'button')?.name).toBe('Reset');
    expect(nodes.find((node) => node.testId === 'wrapper')).toBeUndefined();
  });

  it('lists neither the document of a frame with no box nor the options of a select with none', async () => {
    await page.setContent(`
      <iframe style="width:0;height:0;border:0" srcdoc="<button>Pay</button>"></iframe>
      <iframe style="width:200px;height:100px" srcdoc="<button>Shown pay</button>"></iframe>
      <select aria-label="Folded" style="width:0;height:0;padding:0;border:0"><option>plain</option><option>warm</option></select>
      <select aria-label="Shown"><option>cool</option></select>
    `);
    const nodes = await page.nodes();
    const buttons = nodes.filter((node) => node.role === 'button').map((node) => node.name);
    const options = nodes.filter((node) => node.role === 'option').map((node) => node.name);
    expect(buttons).toEqual(['Shown pay']);
    expect(options).toEqual(['cool']);
    expect(nodes.filter((node) => node.role === 'combobox').map((node) => node.name)).toEqual(['Shown']);
  });
});

describe('a frame\'s document', () => {
  it('places its boxes past the frame\'s border and padding', async () => {
    await page.setContent('<iframe style="margin:13px;border:7px solid;padding:5px;width:200px;height:100px" srcdoc="<button style=position:absolute;left:10px;top:4px;width:60px;height:20px>Framed</button>"></iframe>');
    const node = (await page.nodes()).find((candidate) => candidate.name === 'Framed')!;
    const frame = (await page.borderBox('iframe'))!;
    expect(node.rect).toEqual({ x: frame.x + 22, y: frame.y + 16, width: 60, height: 20 });
  });
});

describe('an inert subtree', () => {
  it('leaves the tree, as Chrome drops it, though it is not hidden', async () => {
    await page.setContent(`
      <main inert><h2>Behind the drawer</h2><button id="inert-save">Save</button></main>
      <button>Close drawer</button>
    `);
    const names = (await page.nodes()).map((node) => node.name).filter((name) => name !== undefined);
    expect(names).toContain('Close drawer');
    expect(names).not.toContain('Save');
    expect(names).not.toContain('Behind the drawer');
    expect(await isHidden('#inert-save')).toBe(false);
  });

  it('lists nothing under an inert document root, and nothing slotted into an inert slot of a closed root', async () => {
    await page.setContent('<!doctype html><html inert><body><button>Whole page</button></body></html>');
    expect((await page.nodes()).filter((node) => node.role === 'button')).toEqual([]);
    await page.setContent(`
      <inert-slot><button>Slotted</button></inert-slot>
      <button>Outside</button>
      <script>
        customElements.define('inert-slot', class extends HTMLElement {
          connectedCallback() { this.attachShadow({ mode: 'closed' }).innerHTML = '<div inert><slot></slot></div>'; }
        });
      </script>
    `);
    const buttons = (await page.nodes()).filter((node) => node.role === 'button').map((node) => node.name);
    expect(buttons).toEqual(['Outside']);
  });
});

describe('an open modal dialog', () => {
  const buttonNames = async () => (await page.nodes()).filter((node) => node.role === 'button').map((node) => node.name);

  it('leaves the page behind it out of the tree, though it is not hidden', async () => {
    await page.setContent(`
      <main><h2>Store</h2><button id="behind">Add to cart</button></main>
      <dialog id="consent"><p>We use cookies.</p><button>Accept</button></dialog>
      <script>document.getElementById('consent').showModal();</script>
    `);
    const names = (await page.nodes()).map((node) => node.name).filter((name) => name !== undefined);
    expect(names).toContain('Accept');
    expect(names).not.toContain('Add to cart');
    expect(names).not.toContain('Store');
    expect(await isHidden('#behind')).toBe(false);
  });

  it('keeps the dialog holding focus when two were shown out of tree order, with no show order recorded', async () => {
    await page.setContent(`
      <dialog id="first"><button>First dialog</button></dialog>
      <dialog id="second"><button>Second dialog</button></dialog>
      <script>document.getElementById('second').showModal(); document.getElementById('first').showModal();</script>
    `);
    expect(await buttonNames()).toEqual(['First dialog']);
  });

  it('leaves the page alone for a dialog shown without a modal, and once a modal dialog closes', async () => {
    await page.setContent(`
      <button>Page button</button>
      <dialog id="plain"><button>Plain dialog</button></dialog>
      <dialog id="modal"><button>Modal dialog</button></dialog>
      <script>
        document.getElementById('plain').show();
        document.getElementById('modal').showModal();
        document.getElementById('modal').close();
      </script>
    `);
    expect(await buttonNames()).toEqual(['Page button', 'Plain dialog']);
  });

  it('shows a dialog rendered inside an inert ancestor, which a modal dialog escapes as Chrome lets it take focus', async () => {
    await page.setContent(`
      <main inert><h2>Behind</h2><dialog id="inside"><button>Confirm</button></dialog></main>
      <script>document.getElementById('inside').showModal();</script>
    `);
    const names = (await page.nodes()).map((node) => node.name).filter((name) => name !== undefined);
    expect(names).toContain('Confirm');
    expect(names).not.toContain('Behind');
    await page.setContent('<!doctype html><html inert><body><dialog id="root"><button>Whole page</button></dialog><script>document.getElementById("root").showModal();</script></body></html>');
    expect(await buttonNames()).toEqual(['Whole page']);
  });

  it('shows a dialog slotted through an inert shadow wrapper, and light controls slotted into a dialog under one', async () => {
    await page.setContent(`
      <slot-wrapper id="wrapper"><button>Behind</button><dialog id="slotted"><button>Confirm</button></dialog></slot-wrapper>
      <script>
        document.getElementById('wrapper').attachShadow({ mode: 'open' }).innerHTML = '<div inert><slot></slot></div>';
        document.getElementById('slotted').showModal();
      </script>
    `);
    expect(await buttonNames()).toEqual(['Confirm']);
    await page.setContent(`
      <dialog-host id="host"><button>Light</button></dialog-host>
      <script>
        const root = document.getElementById('host').attachShadow({ mode: 'open' });
        root.innerHTML = '<div inert><dialog id="shadow"><button>Shadow</button><slot></slot></dialog></div>';
        root.getElementById('shadow').showModal();
      </script>
    `);
    expect((await buttonNames()).toSorted((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual(['Light', 'Shadow']);
  });
});

describe('the tree walk through hidden content', () => {
  it('walks into a visibility: hidden subtree for a child that shows again, and stops at aria-hidden and skipped content', async () => {
    await page.setContent(`
      <div style="visibility:hidden"><button>Hidden parent</button><div><button style="visibility:visible">Shown child</button></div></div>
      <div aria-hidden="true"><button>Decorative</button></div>
      <div style="content-visibility:hidden;width:50px;height:50px" data-testid="skipping">Skipped text<button>Skipped</button></div>
      <div style="display:contents;visibility:hidden"><button>Contents hidden</button></div>
    `);
    const nodes = await page.nodes();
    const buttons = nodes.filter((node) => node.role === 'button');
    expect(buttons.map((node) => [node.name, node.states?.hidden])).toEqual([['Shown child', undefined]]);
    const skipping = nodes.find((node) => node.testId === 'skipping');
    expect(skipping?.states?.hidden).toBeUndefined();
    expect(skipping?.text).toBe('');
    expect(await page.on(testIdSelector('skipping'), (element) => element.innerText)).toBe('');
  });
});

describe('a read of content the page skips', () => {
  it('reads the text of content-visibility: auto rows and lays out skipped content once, not once for each element read', async () => {
    const rows = Array.from({ length: 60 }, (_, index) => `
      <div style="content-visibility:auto;contain-intrinsic-size:auto 40px" data-testid="row ${String(index)}"><button>Act ${String(index)}</button></div>
      <details><summary>More ${String(index)}</summary><p>Body <button data-testid="inner-${String(index)}">Inner ${String(index)}</button></p></details>
    `).join('');
    await page.setContent(`<div style="height:3000px"></div><section data-testid="rows">${rows}</section>`);
    const { session } = page.handle.target(undefined).page;
    await session.send('Performance.enable');
    const layouts = async () => (await session.send('Performance.getMetrics')).metrics.find((metric) => metric.name === 'LayoutCount')?.value ?? Number.NaN;
    const before = await layouts();
    const nodes = await page.readAll();
    const after = await layouts();
    await session.send('Performance.disable');
    const buttons = nodes.filter((node) => node.role === 'button');
    expect(buttons.map((node) => [node.name, node.states.hidden, node.text])).toContainEqual(['Act 59', false, 'Act 59']);
    expect(nodes.find((node) => node.testId === 'row 59')?.text).toBe('Act 59');
    expect(nodes.find((node) => node.testId === 'rows')?.text).toContain('Act 59');
    expect(buttons.map((node) => [node.testId, node.states.hidden])).toContainEqual(['inner-59', true]);
    expect(after - before).toBeLessThan(10);
  });

  it('reads past a custom element whose own checkVisibility throws or answers for something else', async () => {
    await page.setContent(`
      <probe-host><button>Inside</button></probe-host>
      <probe-switch role="switch" aria-checked="false" tabindex="0">Weekend notifications</probe-switch>
      <script>
        customElements.define('probe-host', class extends HTMLElement {
          checkVisibility() { throw new Error('page checkVisibility'); }
        });
        customElements.define('probe-switch', class extends HTMLElement {
          checkVisibility() { return false; }
        });
      </script>
    `);
    const nodes = await page.readAll();
    expect(nodes.filter((node) => node.role === 'button').map((node) => [node.name, node.states.hidden])).toEqual([['Inside', false]]);
    expect(nodes.filter((node) => node.role === 'switch').map((node) => [node.name, node.states.hidden])).toEqual([['Weekend notifications', false]]);
  });
});
