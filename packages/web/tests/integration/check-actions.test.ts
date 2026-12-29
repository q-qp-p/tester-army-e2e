import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorAction, LocatorExpression, NodeRef } from '@e2e-dev/core/engine';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';
import { call } from '../helpers/harness.ts';
import { frameNode, selectorNode } from '../helpers/locators.ts';

let host: DomPage;
let server: Server;
let origin: string;

beforeAll(async () => {
  host = await openDomPage();
  server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(
      request.url === '/'
        ? '<label><input type="radio" name="plan" id="pro" onchange="location.href = \'/next\'">Pro</label>'
        : '<p>Next page</p>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await host?.close();
  await new Promise((resolve) => server.close(resolve));
});

const test = it.extend<{ page: DomPage }>({
  page: async ({}, use) => {
    const page = await host.another();
    try {
      await use(page);
    } finally {
      await page.close();
    }
  },
});

const REFUSAL_TIMEOUT_MS = 500;

async function refOf(page: DomPage, target: string | LocatorExpression): Promise<NodeRef> {
  const nodes = await page.locate(typeof target === 'string' ? selectorNode(target) : target);
  expect(nodes).toHaveLength(1);
  return nodes[0]!.ref;
}

async function performOn(page: DomPage, ref: NodeRef, action: LocatorAction, timeoutMs = 2000): Promise<Error | undefined> {
  return page.handle.perform(ref, action, call({ timeoutMs })).then(() => undefined, (cause: Error) => cause);
}

async function perform(page: DomPage, target: string | LocatorExpression, action: LocatorAction, timeoutMs?: number): Promise<Error | undefined> {
  return performOn(page, await refOf(page, target), action, timeoutMs);
}

function isChecked(page: DomPage, selector: string): Promise<boolean> {
  return page.on(selector, (element) => (element as HTMLInputElement).checked);
}

function ariaChecked(page: DomPage, selector: string): Promise<string | null> {
  return page.on(selector, (element) => element.getAttribute('aria-checked'));
}

function clicks(page: DomPage): Promise<number> {
  return page.evaluate(() => (window as unknown as { clicks: number }).clicks);
}

const COUNT_CLICKS = '<script>window.clicks = 0; document.addEventListener("click", () => window.clicks++, true)</script>';

describe('check and uncheck', () => {
  test('checks a radio the app replaces with its selected view', async ({ page }) => {
    await page.setContent(`
      <div id="plan"><label><input type="radio" name="plan" id="pro"
        onchange="document.getElementById('plan').innerHTML = '<p>Pro selected</p>'">Pro</label></div>`);
    expect(await perform(page, '#pro', { kind: 'check' })).toBeUndefined();
    expect(await page.on('#plan', (element) => element.textContent)).toBe('Pro selected');
  });

  test('leaves what replaced the control to the next read, even an unchecked copy', async ({ page }) => {
    await page.setContent(`
      <div id="terms"><label><input type="checkbox" id="box"
        onchange="document.getElementById('terms').innerHTML = '<label><input type=checkbox id=box>Agree</label>'">Agree</label></div>`);
    expect(await perform(page, '#box', { kind: 'check' })).toBeUndefined();
    expect(await isChecked(page, '#box')).toBe(false);
  });

  test('checks a radio that navigates on change', async ({ page }) => {
    await page.goto(`${origin}/`);
    expect(await perform(page, '#pro', { kind: 'check' })).toBeUndefined();
    await expect.poll(() => page.url()).toBe(`${origin}/next`);
  });

  test('checks and unchecks a checkbox, and clicks nothing already in the wanted state', async ({ page }) => {
    await page.setContent(`${COUNT_CLICKS}<label><input type="checkbox" id="box">Notify</label>`);
    const box = await refOf(page, '#box');
    expect(await performOn(page, box, { kind: 'check' })).toBeUndefined();
    expect(await performOn(page, box, { kind: 'check' })).toBeUndefined();
    expect(await isChecked(page, '#box')).toBe(true);
    expect(await performOn(page, box, { kind: 'uncheck' })).toBeUndefined();
    expect(await isChecked(page, '#box')).toBe(false);
    expect(await clicks(page)).toBe(2);
  });

  test('reads the native checked state and type, not getters the page defines on the box', async ({ page }) => {
    await page.setContent(`<label><input type="checkbox" id="all">Select all</label>
    <label><input is="digest-switch" type="checkbox" id="digest">Daily digest</label><script>
      const all = document.getElementById('all');
      all.indeterminate = true;
      const { get, set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
      Object.defineProperty(all, 'checked', { set, get() { return this.indeterminate || get.call(this); } });
      customElements.define('digest-switch', class extends HTMLInputElement { get type() { return 'switch'; } }, { extends: 'input' });
    </script>`);
    expect(await perform(page, '#all', { kind: 'check' })).toBeUndefined();
    expect(await isChecked(page, '#all')).toBe(true);
    expect(await perform(page, '#digest', { kind: 'check' })).toBeUndefined();
    expect(await isChecked(page, '#digest')).toBe(true);
  });

  test('checks an ARIA checkbox', async ({ page }) => {
    await page.setContent(`
      <div role="checkbox" id="box" aria-checked="false" tabindex="0"
        onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Notify</div>`);
    expect(await perform(page, '#box', { kind: 'check' })).toBeUndefined();
    expect(await ariaChecked(page, '#box')).toBe('true');
  });

  test('checks a native option by its aria-checked', async ({ page }) => {
    await page.setContent(`
      <select multiple onchange="this.options[0].ariaChecked = String(this.options[0].selected)">
        <option id="blue" aria-checked="false">Blue</option><option>Red</option></select>`);
    expect(await perform(page, '#blue', { kind: 'check' })).toBeUndefined();
    expect(await page.on('#blue', (option) => [(option as HTMLOptionElement).selected, option.ariaChecked])).toEqual([true, 'true']);
  });

  test('waits for a controlled checkbox that commits its state after a timer', async ({ page }) => {
    await page.setContent(`
      <label><input type="checkbox" id="box"
        onclick="const box = this; const next = box.checked; event.preventDefault();
          setTimeout(() => { box.checked = next; }, 300)">Notify</label>`);
    expect(await perform(page, '#box', { kind: 'check' })).toBeUndefined();
    expect(await isChecked(page, '#box')).toBe(true);
  });

  test('waits for a switch whose aria-checked flips after a timer', async ({ page }) => {
    await page.setContent(`
      <button role="switch" id="toggle" aria-checked="true"
        onclick="setTimeout(() => this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true')), 300)">Wi-Fi</button>`);
    expect(await perform(page, '#toggle', { kind: 'uncheck' })).toBeUndefined();
    expect(await ariaChecked(page, '#toggle')).toBe('false');
  });

  test('checks the checkbox a switch label wraps, not the label', async ({ page }) => {
    await page.setContent('<label role="switch" aria-checked="false" id="sms"><input type="checkbox" id="box" hidden>SMS reminders</label>');
    expect(await perform(page, '#sms', { kind: 'check' })).toBeUndefined();
    expect(await isChecked(page, '#box')).toBe(true);
  });

  test('fails a rejected click on a control a later re-render replaces', async ({ page }) => {
    await page.setContent(`
      <div id="terms"><label><input type="checkbox" id="box" onclick="event.preventDefault();
        setTimeout(() => { document.getElementById('terms').innerHTML = '<label><input type=checkbox id=box>Agree</label>'; }, 300)">Agree</label></div>`);
    expect(await perform(page, '#box', { kind: 'check' })).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'check clicked the control but its checked state did not change before the control was replaced',
    });
  });

  test('reads a positional control again only when its click did not remove it from the list', async ({ page }) => {
    const items = (button: (name: string) => string) => `<ul id="list">${['Alpha', 'Beta'].map((name) => `<li>${button(name)}</li>`).join('')}</ul>`;
    const first = (selector: string): LocatorExpression => ({ kind: 'index', source: selectorNode(selector), index: 'first' });
    const unchanged = { code: 'NOT_ACTIONABLE', message: 'check clicked the control but its checked state did not change' };

    await page.setContent(items((name) => `<button role="checkbox" aria-checked="false"
      onclick="window.done = [...(window.done ?? []), '${name}']; this.parentElement.remove()">${name}</button>`));
    expect(await perform(page, first('[role=checkbox]'), { kind: 'check' })).toBeUndefined();
    expect(await page.evaluate(() => (window as unknown as { done: string[] }).done)).toEqual(['Alpha']);

    await page.setContent(items((name) => `<button role="checkbox" aria-checked="false" onclick="list.innerHTML = list.innerHTML">${name}</button>`));
    expect(await perform(page, first('[role=checkbox]'), { kind: 'check' }, REFUSAL_TIMEOUT_MS)).toMatchObject(unchanged);

    await page.setContent(items((name) => `<label><input type="checkbox"
      onclick="event.preventDefault(); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox' }))">${name}</label>`));
    expect(await perform(page, first('label'), { kind: 'check' }, REFUSAL_TIMEOUT_MS)).toMatchObject(unchanged);

    await page.setContent(items((name) => `<label><input type="checkbox"
      onclick="event.preventDefault(); const item = this.closest('li'); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox' })); item.parentElement.append(item)">${name}</label>`));
    expect(await perform(page, first('label'), { kind: 'check' }, REFUSAL_TIMEOUT_MS)).toMatchObject(unchanged);
  });

  test('fails a click that left the control as it was', async ({ page }) => {
    await page.setContent('<label><input type="checkbox" id="box" onclick="event.preventDefault()">Locked</label>');
    expect(await perform(page, '#box', { kind: 'check' }, 500)).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'check clicked the control but its checked state did not change',
    });
  });

  test('refuses to uncheck a radio without clicking it', async ({ page }) => {
    await page.setContent(`${COUNT_CLICKS}<label><input type="radio" name="plan" id="pro" checked>Pro</label>`);
    expect(await perform(page, '#pro', { kind: 'uncheck' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await clicks(page)).toBe(0);
  });

  test('unchecks an ARIA radio by clicking it, leaving the radio behavior to its script', async ({ page }) => {
    await page.setContent(`
      <div role="radio" id="pro" aria-checked="true" tabindex="0"
        onclick="this.setAttribute('aria-checked', 'false')">Pro</div>`);
    expect(await perform(page, '#pro', { kind: 'uncheck' })).toBeUndefined();
    expect(await ariaChecked(page, '#pro')).toBe('false');
  });

  test('fails an ARIA radio whose click keeps it checked', async ({ page }) => {
    await page.setContent('<div role="radio" id="pro" aria-checked="true" tabindex="0">Pro</div>');
    expect(await perform(page, '#pro', { kind: 'uncheck' }, 500)).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('its checked state did not change'),
    });
  });

  test('refuses a control that cannot be checked, and the text inside a non-button switch', async ({ page }) => {
    await page.setContent(`
      <button id="go">Go</button>
      <div role="switch" aria-checked="false" tabindex="0" onclick="this.setAttribute('aria-checked', 'true')"><span id="wifi">Wi-Fi</span></div>`);
    expect(await perform(page, '#go', { kind: 'check' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await perform(page, '#wifi', { kind: 'check' }, 500)).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await ariaChecked(page, '[role=switch]')).toBe('false');
  });
});

describe('a control gone before the click', () => {
  test('stays a retryable stale node: nothing was dispatched', async ({ page }) => {
    await page.setContent('<label><input type="checkbox" id="box">Notify</label>');
    const box = await refOf(page, '#box');
    await page.evaluate(() => document.getElementById('box')!.remove());
    expect(await performOn(page, box, { kind: 'check' })).toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  test('checks the control the locator matches once its hidden frame shows', async ({ page }) => {
    await page.setContent('<iframe hidden srcdoc="<input type=checkbox id=old checked data-pick><input type=checkbox id=new>"></iframe>');
    const pick = frameNode('iframe', selectorNode('[data-pick]'));
    const old = await refOf(page, pick);
    const checking = performOn(page, old, { kind: 'check' });
    await page.evaluate(() => {
      const frame = document.querySelector('iframe')!;
      frame.contentDocument!.getElementById('old')!.removeAttribute('data-pick');
      frame.contentDocument!.getElementById('new')!.setAttribute('data-pick', '');
      frame.hidden = false;
    });
    expect(await checking).toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(await perform(page, pick, { kind: 'check' })).toBeUndefined();
    expect(await page.evaluate(() => [...document.querySelector('iframe')!.contentDocument!.querySelectorAll('input')].map((box) => box.checked))).toEqual([true, true]);
  });
});

const ELEMENT_PLUS_CSS = `
.el-radio-button{outline:none;display:inline-block;position:relative}
.el-radio-button__original-radio{opacity:0;z-index:-1;outline:none;position:absolute}
.el-radio-button__inner{white-space:nowrap;vertical-align:middle;background:#fff;border:1px solid #dcdfe6;line-height:1;cursor:pointer;display:inline-block;position:relative;padding:8px 15px}
.el-checkbox{cursor:pointer;display:inline-flex;align-items:center;position:relative}
.el-checkbox__input{white-space:nowrap;cursor:pointer;outline:none;display:inline-flex;position:relative}
.el-checkbox__original{opacity:0;z-index:-1;outline:none;width:0;height:0;margin:0;position:absolute}
.el-checkbox__inner{display:inline-block;position:relative;border:1px solid #dcdfe6;width:14px;height:14px;background:#fff;z-index:1}
.el-radio{cursor:pointer;display:inline-flex;align-items:center;position:relative}
.el-radio__input{white-space:nowrap;cursor:pointer;outline:none;display:inline-flex;position:relative}
.el-radio__original{opacity:0;z-index:-1;outline:none;margin:0;position:absolute;top:0;bottom:0;left:0;right:0}
.el-radio__inner{border:1px solid #dcdfe6;border-radius:100%;width:14px;height:14px;background:#fff;position:relative;display:inline-block}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:10}
`;

const ELEMENT_PLUS_CONTROLS = `
<label class="el-radio-button"><input class="el-radio-button__original-radio" type="radio" name="mode" id="install"><span class="el-radio-button__inner">安装</span></label>
<label class="el-radio-button"><input class="el-radio-button__original-radio" type="radio" name="mode" id="remove"><span class="el-radio-button__inner">卸载</span></label>
<label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="checkbox" id="agree"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Agree</span></label>
<label class="el-radio"><span class="el-radio__input"><input class="el-radio__original" type="radio" name="size" id="large"><span class="el-radio__inner"></span></span><span class="el-radio__label">Large</span></label>
`;

const ELEMENT_PLUS_PAGE = `<style>${ELEMENT_PLUS_CSS}</style>${ELEMENT_PLUS_CONTROLS}`;

const ELEMENT_PLUS_CASES = [
  ['radio-button', '#install'],
  ['checkbox', '#agree'],
  ['radio', '#large'],
] as const;

describe('a control its own label covers', () => {
  test.concurrent.for(ELEMENT_PLUS_CASES)('checks an Element Plus %s', async ([, selector], { page }) => {
    await page.setContent(ELEMENT_PLUS_PAGE);
    expect(await perform(page, selector, { kind: 'check' })).toBeUndefined();
    expect(await isChecked(page, selector)).toBe(true);
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('taps an Element Plus %s', async ([, selector], { page }) => {
    await page.setContent(ELEMENT_PLUS_PAGE);
    expect(await perform(page, selector, { kind: 'tap' })).toBeUndefined();
    expect(await isChecked(page, selector)).toBe(true);
  });

  test.concurrent('unchecks an Element Plus checkbox, and refuses an Element Plus radio without clicking it', async ({ page }) => {
    await page.setContent(`${COUNT_CLICKS}${ELEMENT_PLUS_PAGE}`);
    await page.evaluate(() => {
      for (const id of ['agree', 'large']) (document.getElementById(id) as HTMLInputElement).checked = true;
    });
    expect(await perform(page, '#agree', { kind: 'uncheck' })).toBeUndefined();
    expect(await isChecked(page, '#agree')).toBe(false);
    const before = await clicks(page);
    expect(await perform(page, '#large', { kind: 'uncheck' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await isChecked(page, '#large')).toBe(true);
    expect(await clicks(page)).toBe(before);
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('still refuses an Element Plus %s under a modal', async ([, selector], { page }) => {
    await page.setContent(`${ELEMENT_PLUS_PAGE}<div class="modal"></div>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(page, selector, action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await isChecked(page, selector)).toBe(false);
    }
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('waits out a loading mask over an Element Plus %s', async ([, selector], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`${ELEMENT_PLUS_PAGE}<div class="modal"></div>
        <script>setTimeout(() => document.querySelector('.modal').remove(), 300)</script>`);
      expect(await perform(page, selector, action)).toBeUndefined();
      expect(await isChecked(page, selector)).toBe(true);
    }
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('waits for an Element Plus %s in a dialog that opens later', async ([, selector], { page }) => {
    for (const display of ['display:none', 'visibility:hidden']) {
      for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
        await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style><div id="dialog" style="${display}">${ELEMENT_PLUS_CONTROLS}</div>
          <script>setTimeout(() => document.getElementById('dialog').removeAttribute('style'), 300)</script>`);
        expect(await perform(page, selector, action)).toBeUndefined();
        expect(await isChecked(page, selector)).toBe(true);
      }
    }
  });

  test.concurrent('checks a radio that its label covers from outside the label box', async ({ page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`
        <label style="display:inline-block;width:60px;height:20px">Pick<input type="radio" id="r"
          style="position:absolute;left:200px;top:100px;opacity:0;z-index:-1"><span
          style="position:absolute;left:190px;top:90px;width:40px;height:40px;background:#fff"></span></label>`);
      expect(await perform(page, '#r', action)).toBeUndefined();
      expect(await isChecked(page, '#r')).toBe(true);
    }
  });

  test.concurrent('checks a boxless checkbox through its first visible label, past a hidden one', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="display:none">A</label>
      <label for="c">B</label>`);
    expect(await perform(page, '#c', { kind: 'check' })).toBeUndefined();
    expect(await isChecked(page, '#c')).toBe(true);
  });

  test.concurrent('checks a boxless checkbox past a label hidden by visibility, which keeps its box', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="visibility:hidden">A</label>
      <label for="c">B</label>`);
    expect(await perform(page, '#c', { kind: 'check' })).toBeUndefined();
    expect(await isChecked(page, '#c')).toBe(true);
  });

  test.concurrent('still refuses a radio under a link in its own label, and follows no link', async ({ page }) => {
    await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style>
      <label class="el-radio-button"><input class="el-radio-button__original-radio" type="radio" name="mode" id="install">
        <a href="#went" class="el-radio-button__inner">安装</a></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(page, '#install', action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('another element (a) would receive the click'),
      });
      expect(await isChecked(page, '#install')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses a boxless checkbox whose visible label has a link at its centre', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="display:inline-block"><a href="#went">Terms</a></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(page, '#c', action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('another element (a) would receive the click'),
      });
      expect(await isChecked(page, '#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses an Element Plus radio-button a disabled fieldset holds', async ({ page }) => {
    await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style><fieldset disabled>${ELEMENT_PLUS_CONTROLS}</fieldset>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(page, '#install', action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('it is disabled'),
      });
      expect(await isChecked(page, '#install')).toBe(false);
    }
  });

  test.concurrent('still refuses a boxless checkbox whose every label is hidden', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="display:none">A</label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(page, '#c', action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: 'the element cannot take the action: it has no box on screen (hidden, or empty)',
      });
      expect(await isChecked(page, '#c')).toBe(false);
    }
  });

  test.concurrent('still refuses a disabled Element Plus radio-button', async ({ page }) => {
    await page.setContent(ELEMENT_PLUS_PAGE.replace('id="install"', 'id="install" disabled'));
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(page, '#install', action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await isChecked(page, '#install')).toBe(false);
    }
  });

  test.concurrent('checks an Element Plus radio-button inside a shadow root', async ({ page }) => {
    await page.setContent(`<div id="host"></div><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(ELEMENT_PLUS_PAGE)};
    </script>`);
    expect(await perform(page, '#install', { kind: 'check' })).toBeUndefined();
    expect(await isChecked(page, '#install')).toBe(true);
  });
});

describe('a checkbox or radio an observation lists over no box', () => {
  test.concurrent('takes a tap on its listed node, so the walk lists none a tap cannot reach', async ({ page }) => {
    await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style>
      <label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="checkbox" id="agree"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Agree</span></label>
      <label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="radio" id="small"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Small</span></label>
      <label style="display:contents"><input class="el-checkbox__original" type="checkbox" id="contents"><span class="el-checkbox__inner"></span>Contents</label>
      <label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="checkbox" id="terms"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Accept <a href="#went">the Terms and Conditions</a></span></label>`);
    const nodes = await page.nodes();
    const listed = nodes.filter((node) => node.role === 'checkbox' || node.role === 'radio');
    expect(listed.map((node) => node.name)).toEqual(['Agree', 'Small']);
    for (const [index, selector] of ['#agree', '#small'].entries()) {
      expect(await page.on(selector, (input) => input.getBoundingClientRect().width), selector).toBe(0);
      expect(await performOn(page, listed[index]!.ref, { kind: 'tap' }), selector).toBeUndefined();
      expect(await isChecked(page, selector), selector).toBe(true);
    }
    const text = nodes.find((node) => node.text === 'Contents');
    expect(text).toBeDefined();
    expect(await performOn(page, text!.ref, { kind: 'tap' })).toBeUndefined();
    expect(await isChecked(page, '#contents')).toBe(true);
  });
});

describe('a scroll into view of an element that never stops moving', () => {
  test('fails NOT_ACTIONABLE and names the reason', async ({ page }) => {
    await page.setContent(
      '<style>@keyframes s{from{margin-left:0}to{margin-left:200px}}</style>'
        + '<div style="height:3000px"></div><button style="animation: s 0.1s infinite alternate">Move</button>',
    );
    expect(await perform(page, 'button', { kind: 'scrollIntoView' }, REFUSAL_TIMEOUT_MS)).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/cannot be scrolled into view: it is still moving/),
    });
  });
});

describe('a selectOption for an option the select does not have', () => {
  test('names the missing option, also when the select is enabled late', async ({ page }) => {
    await page.setContent('<select id="country"><option>Germany</option><option>France</option></select>');
    expect(await perform(page, '#country', { kind: 'selectOption', value: 'Poland' }, REFUSAL_TIMEOUT_MS)).toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
      message: expect.stringContaining('no option matches {"label":"Poland"}; the options are "Germany", "France"'),
    });
    expect(await perform(page, '#country', { kind: 'selectOption', value: 'France' }, REFUSAL_TIMEOUT_MS)).toBeUndefined();
    await page.setContent('<select id="late" disabled><option>Germany</option></select>');
    await page.evaluate(() => void setTimeout(() => ((document.getElementById('late') as HTMLSelectElement).disabled = false), 150));
    const late = await perform(page, '#late', { kind: 'selectOption', value: 'Poland' }, 1000);
    expect(late?.message).toContain('no option matches {"label":"Poland"}');
  });
});

describe('a control its own label covers, inside a frame', () => {
  test.concurrent('checks an Element Plus radio-button', async ({ page }) => {
    await page.setContent(`<p>Outer</p><iframe srcdoc="${ELEMENT_PLUS_PAGE.replaceAll('"', '&quot;')}"></iframe>`);
    expect(await perform(page, frameNode('iframe', selectorNode('#install')), { kind: 'check' })).toBeUndefined();
    expect(await page.on('iframe', (frame) => (frame as HTMLIFrameElement).contentDocument!.querySelector<HTMLInputElement>('#install')!.checked)).toBe(true);
  });
});

describe('an action cancelled while its stand-in read is in flight', () => {
  test.concurrent('clicks nothing', async ({ page }) => {
    for (const [selector, action] of [['#install', { kind: 'tap' }], ['#install', { kind: 'check' }], ['#plain', { kind: 'tap' }]] as const) {
      await page.setContent(`${ELEMENT_PLUS_PAGE}<input type="checkbox" id="plain">`);
      const ref = await refOf(page, selector);
      await page.evaluate(() => setTimeout(() => { const until = Date.now() + 400; while (Date.now() < until); }, 0));
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('cancelled')), 100);
      await expect(page.handle.perform(ref, action, call({ timeoutMs: 2000, signal: controller.signal }))).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(await isChecked(page, selector)).toBe(false);
    }
  });
});

describe('a box the app checks while the check waits for it', () => {
  test('clicks nothing, so the state the app set stays', async ({ page }) => {
    await page.setContent('<input type="checkbox" id="box" disabled onchange="window.saved = this.checked">');
    const box = await refOf(page, '#box');
    await page.evaluate(() => {
      setTimeout(() => {
        const loaded = document.querySelector<HTMLInputElement>('#box')!;
        loaded.checked = true;
        loaded.disabled = false;
      }, 300);
    });
    expect(await performOn(page, box, { kind: 'check' }, 5000)).toBeUndefined();
    expect(await page.evaluate(() => [document.querySelector<HTMLInputElement>('#box')!.checked, Reflect.get(window, 'saved') ?? null])).toEqual([true, null]);
  });
});
