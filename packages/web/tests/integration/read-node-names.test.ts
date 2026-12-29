import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readSemanticsFunction, SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';
import { flatten, openDomPage, testIdSelector, type DomPage } from '../helpers/dom-page.ts';
import { labelNode, roleNode, selectorNode } from '../helpers/locators.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage();
});

afterAll(async () => {
  await page?.close();
});

describe('placeholder names', () => {
  it('names text controls by placeholder in HTML-AAM order and carries the attribute', async () => {
    await page.setContent(`
      <input type="search" placeholder="Search products" data-testid="search">
      <textarea placeholder="Leave a note" data-testid="note"></textarea>
      <label for="email">Email</label><input id="email" type="email" placeholder="you@example.test">
      <input type="text" title="Promo code" placeholder="Enter code" data-testid="promo">
      <input type="text" aria-placeholder="Amount" data-testid="amount">
      <input type="checkbox" placeholder="Not a text control" data-testid="check">
    `);
    const { root, truncated } = await page.observe();
    const byTestId = new Map(flatten(root).map((node) => [node.testId, node]));
    const email = flatten(root).find((node) => node.name === 'Email');

    expect(byTestId.get('search')).toMatchObject({ role: 'searchbox', name: 'Search products' });
    expect(byTestId.get('search')?.attributes?.['placeholder']).toBe('Search products');
    expect(byTestId.get('note')).toMatchObject({ role: 'textbox', name: 'Leave a note' });
    expect(email).toMatchObject({ role: 'textbox', name: 'Email' });
    expect(email?.attributes?.['placeholder']).toBe('you@example.test');
    expect(byTestId.get('promo')?.name).toBe('Promo code');
    expect(byTestId.get('amount')?.name).toBe('Amount');
    expect(byTestId.get('check')?.name).toBeUndefined();
    expect(truncated).toBeUndefined();
  });
});

describe('truncated flag', () => {
  const NODE_BUDGET = 3_000;
  const buttons = (count: number) => Array.from({ length: count }, (_, index) => `<button>Button ${String(index)}</button>`).join('');

  it('reports a walk the node budget stopped, and a whole read as not truncated', async () => {
    await page.setContent(`<main>${buttons(NODE_BUDGET - 2)}</main>`);
    const whole = await page.observe();
    expect(whole.truncated).toBeUndefined();
    expect(flatten(whole.root)).toHaveLength(NODE_BUDGET);

    await page.setContent(`<main>${buttons(NODE_BUDGET - 1)}</main>`);
    const cut = await page.observe();
    expect(cut.truncated).toBe(true);
    expect(flatten(cut.root)).toHaveLength(NODE_BUDGET);
  });

  it('reports a child frame the budget could not enter', async () => {
    const frame = '<iframe srcdoc="<button>Inside</button>"></iframe>';
    await page.setContent(`${buttons(1)}${frame}`);
    const whole = await page.observe();
    expect(whole.truncated).toBeUndefined();
    expect(flatten(whole.root).some((node) => node.name === 'Inside')).toBe(true);

    await page.setContent(`${buttons(NODE_BUDGET - 2)}${frame}`);
    const cut = await page.observe();
    expect(cut.truncated).toBe(true);
    expect(flatten(cut.root).some((node) => node.name === 'Inside')).toBe(false);
  });

  it('does not count an off-site frame it leaves out by design, even with no budget left', async () => {
    await page.setContent(`${buttons(NODE_BUDGET - 2)}<iframe src="data:text/html,<button>Ad</button>"></iframe>`);
    const { root, truncated } = await page.observe();
    expect(flatten(root)).toHaveLength(NODE_BUDGET);
    expect(truncated).toBeUndefined();
  });

  it('reports an on-site frame past the depth limit as truncation', async () => {
    await page.setContent('<button>Top</button>');
    const nest = async (depth: number): Promise<void> => {
      await page.evaluate(async (levels) => {
        let doc = document;
        for (let level = 0; level < levels; level += 1) {
          const iframe = doc.createElement('iframe');
          iframe.srcdoc = `<button>Level ${String(level + 1)}</button>`;
          doc.body.appendChild(iframe);
          await new Promise<void>((resolve) => { iframe.addEventListener('load', () => resolve(), { once: true }); });
          doc = iframe.contentDocument!;
        }
      }, depth);
    };
    await nest(4);
    const within = await page.observe();
    expect(within.truncated).toBeUndefined();
    expect(flatten(within.root).some((node) => node.name === 'Level 4')).toBe(true);

    await page.setContent('<button>Top</button>');
    await nest(5);
    const beyond = await page.observe();
    expect(beyond.truncated).toBe(true);
    expect(flatten(beyond.root).some((node) => node.name === 'Level 5')).toBe(false);
  });
});

const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAAAAAAALAAAAAABAAEAAAIBRAA7';

describe('names from content and precedence', () => {
  const locatedTestIds = (role: string, name: string) => page.testIds(roleNode(role, name));

  it('names a control from its descendants the way the role selector does: aria-label, alt, content, then title', async () => {
    await page.setContent(`
      <button data-testid="img"><img src="${PIXEL}" alt="Search"></button>
      <button data-testid="svg"><svg aria-label="Close" width="10" height="10"></svg></button>
      <button data-testid="nested"><span><img src="${PIXEL}" alt="Deep"></span></button>
      <button data-testid="labelled-span"><span aria-label="Inner"><b>Bold</b></span></button>
      <button data-testid="mixed"><img src="${PIXEL}" alt="Search">Go</button>
      <button data-testid="blocks"><div>A</div><div>B</div></button>
      <button data-testid="titled"><span title="Settings"></span></button>
      <button data-testid="text-over-title"><span title="Tip">Visible</span></button>
      <button data-testid="hidden"><img src="${PIXEL}" alt="Hidden" style="display:none"><span aria-hidden="true">x</span><img src="${PIXEL}" alt="Kept"></button>
      <a href="#" data-testid="link"><img src="${PIXEL}" alt="Home"></a>
      <input type="image" src="${PIXEL}" alt="Go" data-testid="image-input">
      <button data-testid="presentational-alt"><img src="${PIXEL}" role="presentation" alt="icon">Dismiss</button>
      <button data-testid="presentational-title"><span role="none" title="Tip"></span>Open</button>
      <button data-testid="presentational-svg"><svg role="presentation" width="10" height="10"><title>Star icon</title></svg>Bookmark guide</button>
      <button data-testid="svg-desc"><svg role="presentation" width="10" height="10"><desc>Five points</desc></svg>Save</button>
    `);
    const byTestId = await page.nodesByTestId();
    const cases: readonly [testId: string, role: 'button' | 'link', name: string][] = [
      ['img', 'button', 'Search'],
      ['svg', 'button', 'Close'],
      ['nested', 'button', 'Deep'],
      ['labelled-span', 'button', 'Inner'],
      ['mixed', 'button', 'SearchGo'],
      ['blocks', 'button', 'A B'],
      ['titled', 'button', 'Settings'],
      ['text-over-title', 'button', 'Visible'],
      ['hidden', 'button', 'Kept'],
      ['link', 'link', 'Home'],
      ['image-input', 'button', 'Go'],
      ['presentational-alt', 'button', 'Dismiss'],
      ['presentational-title', 'button', 'Open'],
      ['presentational-svg', 'button', 'Bookmark guide'],
      ['svg-desc', 'button', 'Save'],
    ];
    for (const [testId, role, name] of cases) {
      expect(byTestId.get(testId), testId).toMatchObject({ role, name });
      expect(await locatedTestIds(role, name), name).toEqual([testId]);
    }
  });

  it('reads an embedded control by its value, as the role selector does', async () => {
    await page.setContent(`
      <button data-testid="textbox">Flash the screen <input value="3"> times</button>
      <button data-testid="search">Find <input type="search" value="q"> now</button>
      <button data-testid="textarea">Note <textarea>hi</textarea> end</button>
      <button data-testid="aria-label-ignored">Name <input aria-label="ignored" value="v"> end</button>
      <button data-testid="select">Pick <select><option>A</option><option selected>B</option></select> now</button>
      <button data-testid="option-label">Pick <select><option label="Large">L</option></select> now</button>
      <div role="button" data-testid="no-selection">Choose <select><option>A</option><option>B</option></select> now</div>
      <div role="button" data-testid="multiple">Pick <select multiple><option selected>A</option><option selected>B</option></select> now</div>
      <div role="button" data-testid="aria-listbox">Pick <div role="listbox"><div role="option" aria-selected="true">X</div><div role="option">Y</div></div> now</div>
      <div role="button" data-testid="datalist">Find <input list="choices" value="dv"><datalist id="choices"><option>o</option></datalist> now</div>
      <button data-testid="range">Vol <input type="range" min="0" max="10" value="4"> end</button>
      <button data-testid="valuetext">Bass <input type="range" aria-valuetext="four" min="0" max="10" value="4"> end</button>
      <div role="button" data-testid="no-value-attribute">Volume <input type="range" min="0" max="10"> end</div>
      <div role="button" data-testid="spinbutton">Count <input type="number" value="7"> end</div>
      <div role="button" data-testid="progress">Load <progress value="30" max="100"></progress> end</div>
      <div role="button" data-testid="checkbox">Agree <input type="checkbox"> end</div>
      <div role="button" data-testid="hidden-control">Gain <input value="zz" style="display:none"> end</div>
      <div role="button" data-testid="aria-hidden-control">Level <input value="zz" aria-hidden="true"> end</div>
      <span id="count">Count <input value="2"> rows</span><button aria-labelledby="count" data-testid="referenced">z</button>
      <label for="qty">Qty <input value="5"> items</label><input id="qty" data-testid="label-for">
      <label>Inside <input value="9" data-testid="own-label"></label>
      <table>
        <tr data-testid="labelled-checkbox"><td><input type="checkbox" id="done"></td><td>Audit</td></tr>
        <tr data-testid="file"><td>Report</td><td><input type="file"></td></tr>
        <tr data-testid="image-submit"><td>Statement</td><td><input type="image" src="${PIXEL}" width="20" height="20"></td></tr>
        <tr data-testid="labelled-switch"><td><x-toggle id="push" role="switch"></x-toggle></td></tr>
        <tr data-testid="labelled-button"><td><button id="go">Go</button></td><td>Deploy</td></tr>
      </table>
      <label for="done">Done</label><label for="push">Notifications</label><label for="go">Launch</label>
      <script>
        customElements.define('x-toggle', class extends HTMLElement {
          static formAssociated = true;
          constructor() { super(); this.attachInternals(); this.attachShadow({ mode: 'open' }).innerHTML = '<span>Off</span>'; }
        });
      </script>
    `);
    const byTestId = await page.nodesByTestId();
    const cases: readonly [testId: string, role: 'button' | 'textbox' | 'row', name: string][] = [
      ['textbox', 'button', 'Flash the screen 3 times'],
      ['search', 'button', 'Find q now'],
      ['textarea', 'button', 'Note hi end'],
      ['aria-label-ignored', 'button', 'Name v end'],
      ['select', 'button', 'Pick B now'],
      ['option-label', 'button', 'Pick Large now'],
      ['no-selection', 'button', 'Choose A now'],
      ['multiple', 'button', 'Pick A B now'],
      ['aria-listbox', 'button', 'Pick X now'],
      ['datalist', 'button', 'Find dv now'],
      ['range', 'button', 'Vol 4 end'],
      ['valuetext', 'button', 'Bass four end'],
      ['no-value-attribute', 'button', 'Volume end'],
      ['spinbutton', 'button', 'Count 7 end'],
      ['progress', 'button', 'Load 30 end'],
      ['checkbox', 'button', 'Agree end'],
      ['hidden-control', 'button', 'Gain end'],
      ['aria-hidden-control', 'button', 'Level end'],
      ['referenced', 'button', 'Count 2 rows'],
      ['label-for', 'textbox', 'Qty 5 items'],
      ['own-label', 'textbox', 'Inside'],
      ['labelled-checkbox', 'row', 'Done Audit'],
      ['file', 'row', 'Report Choose File'],
      ['image-submit', 'row', 'Statement Submit'],
      ['labelled-switch', 'row', 'Notifications'],
      ['labelled-button', 'row', 'Launch Deploy'],
    ];
    for (const [testId, role, name] of cases) {
      expect(byTestId.get(testId), testId).toMatchObject({ role, name });
      expect(await locatedTestIds(role, name), name).toEqual([testId]);
    }
  });

  it('leaves the alt text and labels of the parts a native select does not draw out of an option\'s name', async () => {
    await page.setContent(`
      <table><tr data-testid="row"><td>Language</td><td><select aria-label="Language">
        <option data-testid="img"><img src="${PIXEL}" alt="Germany flag"> Deutsch</option>
        <option data-testid="svg"><svg role="img" aria-label="France flag" width="9" height="9"></svg> Français</option>
        <option data-testid="svg-title"><svg width="9" height="9"><title>Spain flag</title></svg> Español</option>
        <option data-testid="titled"><i title="Italy flag"></i> Italiano</option>
        <option data-testid="span">Nederlands <span>NL</span></option>
        <option data-testid="contents"><span style="display: contents"><img src="${PIXEL}" alt="Austria flag"></span> Österreich</option>
      </select></td></tr></table>
      <select size="5"><option data-testid="listbox"><img src="${PIXEL}" alt="Japan flag"> 日本語</option></select>
      <style>.custom, .custom::picker(select) { appearance: base-select }</style>
      <select class="custom" aria-label="Region"><option data-testid="drawn"><span style="display: contents"><img src="${PIXEL}" alt="Swiss flag"></span> Schweiz</option></select>
    `);
    await page.act(selectorNode('.custom'), { kind: 'tap' });
    await expect.poll(() => page.evaluate(() => document.querySelector('.custom')!.matches(':open'))).toBe(true);
    const byTestId = await page.nodesByTestId();
    const cases: readonly [testId: string, role: 'option' | 'row', name: string][] = [
      ['img', 'option', 'Deutsch'],
      ['svg', 'option', 'Français'],
      ['svg-title', 'option', 'Español'],
      ['titled', 'option', 'Italiano'],
      ['listbox', 'option', '日本語'],
      ['contents', 'option', 'Österreich'],
      ['drawn', 'option', 'Swiss flag Schweiz'],
      ['row', 'row', 'Language Deutsch'],
    ];
    for (const [testId, role, name] of cases) {
      expect(byTestId.get(testId), testId).toMatchObject({ role, name });
      expect(await locatedTestIds(role, name), name).toEqual([testId]);
    }
    expect(byTestId.get('span')).toMatchObject({ role: 'option', name: 'Nederlands NL' });
  });

  it('keeps an embedded control\'s value out of label text and a secure field\'s value out of every name', async () => {
    await page.setContent(`
      <label for="qty">Qty <input value="5"> items</label><input id="qty" data-testid="label-for">
      <button data-testid="secure">Unlock <input type="password" value="hunter2"> now</button>
      <label for="pin">PIN <input type="password" value="hunter2"> field</label><input id="pin" data-testid="secure-label">
    `);
    const reads = await Promise.all(['label-for', 'secure', 'secure-label'].map((testId) => page.readNode(testIdSelector(testId))));
    const byTestId = new Map(reads.map((raw) => [raw.testId, raw] as const));
    expect(byTestId.get('label-for')?.labels).toEqual(['Qty items']);
    expect(await page.testIds(labelNode('Qty items'))).toEqual(['label-for']);
    expect(byTestId.get('secure')?.name).toBe('Unlock now');
    expect(byTestId.get('secure-label')?.name).toBe('PIN field');
    expect(JSON.stringify(reads)).not.toContain('hunter2');
  });

  it('reads a button input\'s caption as its text, as the text selector does, and no other input\'s value', async () => {
    await page.setContent(`
      <input type="submit" value="Save" data-testid="submit">
      <input type="button" value="Cancel" data-testid="button">
      <input type="reset" value="Clear" data-testid="reset">
      <input type="submit" data-testid="submit-default">
      <input type="text" value="typed" data-testid="text">
    `);
    await page.on(testIdSelector('submit'), (el) => { (el as HTMLInputElement).value = 'Saving…'; });
    const reads = await Promise.all(['submit', 'button', 'reset', 'submit-default', 'text'].map((id) => page.readNode(testIdSelector(id))));
    expect(reads.map((raw) => [raw.testId, raw.text])).toEqual([
      ['submit', 'Saving…'],
      ['button', 'Cancel'],
      ['reset', 'Clear'],
      ['submit-default', ''],
      ['text', ''],
    ]);
    expect(await page.testIds({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Saving…', exact: true } } })).toEqual(['submit']);
  });

  it('leaves noscript fallback markup out of names and label text, as the role and label selectors do', async () => {
    await page.setContent(`
      <a href="#" data-testid="lazy-image"><img alt=""><noscript><img src="shoe.jpg" alt="Running shoe"></noscript>Running shoe</a>
      <button data-testid="button"><noscript>Enable JavaScript</noscript>Buy</button>
      <span id="coupon">Coupon<noscript> code</noscript></span><input aria-labelledby="coupon" data-testid="referenced">
      <label for="q">Search<noscript> (needs JavaScript)</noscript></label><input id="q" data-testid="label-for">
    `);
    const byTestId = await page.nodesByTestId();
    const cases: readonly [testId: string, role: 'link' | 'button' | 'textbox', name: string][] = [
      ['lazy-image', 'link', 'Running shoe'],
      ['button', 'button', 'Buy'],
      ['referenced', 'textbox', 'Coupon'],
      ['label-for', 'textbox', 'Search'],
    ];
    for (const [testId, role, name] of cases) {
      expect(byTestId.get(testId), testId).toMatchObject({ role, name });
      expect(await locatedTestIds(role, name), name).toEqual([testId]);
    }
    const labelFor = await page.readNode('[data-testid="label-for"]');
    expect(labelFor.labels).toEqual(['Search']);
    expect(await page.testIds(labelNode('Search'))).toEqual(['label-for']);
  });

  it('reads aria-labelledby before aria-label, and either before a label element', async () => {
    await page.setContent(`
      <span id="heading">Shipping address</span>
      <input aria-labelledby="heading" aria-label="Address" data-testid="referenced">
      <label for="named">Label text</label><input id="named" aria-label="Aria text" data-testid="labelled">
      <span id="first">First</span><span id="second"><img src="${PIXEL}" alt="Pic"></span>
      <button aria-labelledby="first second" data-testid="two-references">x</button>
      <span id="delivery">Recovery code delivery</span>
      <label for="destination" aria-labelledby="delivery">Delivery method</label><input id="destination" data-testid="label-referenced">
      <fieldset data-testid="legend-labelled"><legend aria-label="Account recovery">Backup settings</legend></fieldset>
      <label for="email" title="Email"></label><input id="email" data-testid="label-titled">
      <fieldset id="address"><legend>Home address</legend><label>Street <input value="12 Ocean Dr"></label></fieldset>
      <button aria-labelledby="edit-label address" data-testid="fieldset-referenced"><span id="edit-label">Edit</span></button>
      <fieldset id="billing"><legend hidden>Billing address</legend><label>Street <input value="1 Bay Rd"></label></fieldset>
      <button aria-labelledby="billing" data-testid="hidden-legend-referenced">Edit</button>
      <span id="contact-note">Note</span><fieldset id="contact" aria-labelledby="contact-note"><legend>Contact</legend>Details</fieldset>
      <button aria-labelledby="contact" data-testid="labelled-fieldset-referenced">Edit</button>
    `);
    const byTestId = await page.nodesByTestId();
    expect(byTestId.get('referenced')).toMatchObject({ role: 'textbox', name: 'Shipping address' });
    expect(byTestId.get('labelled')).toMatchObject({ role: 'textbox', name: 'Aria text' });
    expect(byTestId.get('two-references')).toMatchObject({ role: 'button', name: 'First Pic' });
    expect(byTestId.get('label-referenced')).toMatchObject({ role: 'textbox', name: 'Recovery code delivery' });
    expect(byTestId.get('legend-labelled')).toMatchObject({ role: 'group', name: 'Account recovery' });
    expect(byTestId.get('label-titled')).toMatchObject({ role: 'textbox', name: 'Email' });
    expect(byTestId.get('fieldset-referenced')).toMatchObject({ role: 'button', name: 'Edit Home address' });
    expect(byTestId.get('hidden-legend-referenced')).toMatchObject({ role: 'button', name: 'Billing address' });
    expect(byTestId.get('labelled-fieldset-referenced')).toMatchObject({ role: 'button', name: 'Contact Details' });
    expect(await locatedTestIds('textbox', 'Shipping address')).toEqual(['referenced']);
    expect(await locatedTestIds('textbox', 'Aria text')).toEqual(['labelled']);
    expect(await locatedTestIds('button', 'First Pic')).toEqual(['two-references']);
    expect(await locatedTestIds('textbox', 'Recovery code delivery')).toEqual(['label-referenced']);
    expect(await locatedTestIds('group', 'Account recovery')).toEqual(['legend-labelled']);
    expect(await locatedTestIds('textbox', 'Email')).toEqual(['label-titled']);
    expect(await locatedTestIds('button', 'Edit Home address')).toEqual(['fieldset-referenced']);
    expect(await locatedTestIds('button', 'Billing address')).toEqual(['hidden-legend-referenced']);
    expect(await locatedTestIds('button', 'Contact Details')).toEqual(['labelled-fieldset-referenced']);
    expect(await page.locate(roleNode('textbox', 'Address'))).toHaveLength(0);
  });

  it('reads a referenced target whole when it is hidden, by its own aria-label, and drops hidden parts of a shown one', async () => {
    await page.setContent(`
      <button aria-labelledby="l1" aria-label="Delete" data-testid="hidden-reference"><span id="l1" hidden>Delete account</span></button>
      <button aria-labelledby="l2" aria-label="Delete" data-testid="aria-hidden-reference"><span id="l2" aria-hidden="true">Remove account</span></button>
      <button aria-labelledby="l3" data-testid="nested-hidden-reference">x</button>
      <div hidden><span id="l3">Deep <i style="display:none">gone</i>label</span></div>
      <button aria-labelledby="l4" data-testid="shown-reference">x</button>
      <span id="l4">Shown <i style="display:none">gone</i></span>
      <button aria-labelledby="l9" data-testid="zero-size-reference">x</button>
      <span id="l9" style="position:absolute;width:0;height:0">Permissions<span aria-hidden="true"> gear</span></span>
      <button aria-labelledby="l10" data-testid="aria-hidden-contents-reference">x</button>
      <span id="l10" style="display:contents" aria-hidden="true">Hidden contents</span>
      <button aria-labelledby="l5" data-testid="labelled-reference">x</button>
      <span id="l5" aria-label="Own label">Text</span>
      <button aria-labelledby="l6" data-testid="aria-hidden-ancestor-reference">x</button>
      <div aria-hidden="true"><span id="l6">Label <i style="display:none">gone</i></span></div>
      <button aria-labelledby="l7" data-testid="unslotted-reference">Copy</button>
      <x-tip id="l7" hidden>Copy link</x-tip>
      <button aria-labelledby="l8" data-testid="shown-unslotted-reference">x</button>
      <x-tip id="l8">Unslotted</x-tip>
      <button aria-labelledby="l11" data-testid="hidden-svg-reference">Details</button>
      <svg id="l11" style="display:none"><desc>Sales</desc><text>Up 20%</text></svg>
      <button aria-labelledby="l12" data-testid="shown-svg-reference">Details</button>
      <svg id="l12" width="10" height="10"><desc>Costs</desc><text>Down 5%</text></svg>
      <script>
        document.getElementById('l7').attachShadow({ mode: 'open' });
        document.getElementById('l8').attachShadow({ mode: 'open' }).innerHTML = 'Drawn';
      </script>
    `);
    const byTestId = await page.nodesByTestId();
    const cases: readonly [testId: string, name: string][] = [
      ['hidden-reference', 'Delete account'],
      ['aria-hidden-reference', 'Remove account'],
      ['nested-hidden-reference', 'Deep gone label'],
      ['shown-reference', 'Shown'],
      ['zero-size-reference', 'Permissions'],
      ['aria-hidden-contents-reference', 'Hidden contents'],
      ['labelled-reference', 'Own label'],
      ['aria-hidden-ancestor-reference', 'Label gone'],
      ['unslotted-reference', 'Copy link'],
      ['shown-unslotted-reference', 'Drawn'],
      ['hidden-svg-reference', 'Sales Up 20%'],
      ['shown-svg-reference', 'Down 5%'],
    ];
    for (const [testId, name] of cases) {
      expect(byTestId.get(testId), testId).toMatchObject({ role: 'button', name });
      expect(await locatedTestIds('button', name), name).toEqual([testId]);
    }
  });

  it('resolves an aria-labelledby id in the element\'s own shadow tree, not the document', async () => {
    await page.setContent(`
      <span id="l">Outside</span>
      <x-host></x-host>
      <script>
        const root = document.querySelector('x-host').attachShadow({ mode: 'open' });
        root.innerHTML = '<span id="l">Inside</span><button aria-labelledby="l" data-testid="inside">x</button>';
      </script>
    `);
    const byTestId = await page.nodesByTestId();
    expect(byTestId.get('inside')).toMatchObject({ role: 'button', name: 'Inside' });
    expect(await locatedTestIds('button', 'Inside')).toEqual(['inside']);
  });

  it('follows a descendant reference in a name from content, once per element and never from inside another', async () => {
    await page.setContent(`
      <button data-testid="svg-reference"><svg aria-labelledby="t1" width="10" height="10"><title id="t1">Close</title></svg>Icon</button>
      <button data-testid="block-svg-reference"><svg aria-labelledby="t2" style="display:block" width="10" height="10"><title id="t2">Close</title></svg>Icon</button>
      <button data-testid="svg-title"><svg width="10" height="10"><title>Svg title</title></svg></button>
      <button data-testid="two-references"><span aria-labelledby="p1 p2"></span></button>
      <span id="p1">One</span><span id="p2">Two</span>
      <button data-testid="hidden-target"><span aria-labelledby="p3"></span></button>
      <span id="p3" hidden>Hidden target</span>
      <button data-testid="cycle"><span id="c1" aria-labelledby="c2">A</span><span id="c2" aria-labelledby="c1">B</span></button>
      <button id="ancestor" data-testid="ancestor-reference"><span aria-labelledby="ancestor">A</span>B</button>
      <button id="me" aria-labelledby="me" data-testid="self-reference">Self</button>
      <button data-testid="descendant-self-reference"><span id="act" aria-labelledby="act p1">Download</span></button>
      <button aria-labelledby="r1" data-testid="nested-reference">x</button>
      <span id="r1"><span aria-labelledby="r2">Ref text</span></span><span id="r2">Nested</span>
    `);
    const byTestId = await page.nodesByTestId();
    const cases: readonly [testId: string, name: string][] = [
      ['svg-reference', 'CloseIcon'],
      ['block-svg-reference', 'Close Icon'],
      ['svg-title', 'Svg title'],
      ['two-references', 'One Two'],
      ['hidden-target', 'Hidden target'],
      ['cycle', 'B'],
      ['ancestor-reference', 'AB'],
      ['self-reference', 'Self'],
      ['descendant-self-reference', 'Download One'],
      ['nested-reference', 'Ref text'],
    ];
    for (const [testId, name] of cases) {
      expect(byTestId.get(testId), testId).toMatchObject({ role: 'button', name });
      expect(await locatedTestIds('button', name), name).toEqual([testId]);
    }
  });

  it('reads a descendant\'s content only when its role is named from content or is text or structure', async () => {
    await page.setContent(`
      <ul role="tree" aria-label="Files">
        <li role="treeitem" aria-expanded="true" data-testid="parent"><span>src</span>
          <ul role="group">
            <li role="treeitem" aria-expanded="true" data-testid="nested"><span>lib</span><ul role="group"><li role="treeitem">a.ts</li></ul></li>
          </ul>
        </li>
      </ul>
      <div role="tablist"><button role="tab" aria-selected="true" data-testid="badge">Inbox <span role="status">3</span></button></div>
      <button data-testid="emoji"><span role="img">*</span> Party</button>
      <a href="#" data-testid="figure"><figure><img src="${PIXEL}" alt="Cat"><figcaption>A cat</figcaption></figure></a>
      <a href="#" title="Open story" data-testid="article"><article>Story</article></a>
      <a href="#" title="Quote" data-testid="blockquote"><blockquote>Quote text</blockquote></a>
      <a href="#" data-testid="address"><address>1 Main St</address></a>
      <h2 data-testid="note">Title <span role="note" title="Aside">Note text</span></h2>
      <a href="#" data-testid="structure"><p>Read <strong>more</strong></p><ul><li>about it</li></ul></a>
      <button aria-labelledby="reference" data-testid="reference">x</button><span id="reference">Sent <span role="status">4</span></span>
      <table><tr><td data-testid="nested-table"><table><caption>Tracking events</caption><tr><td>Delivered</td></tr></table></td></tr></table>
      <table><tr><td data-testid="hidden-figcaption">ACME<figure><figcaption hidden>Rising</figcaption><canvas></canvas></figure></td></tr></table>
    `);
    const byTestId = await page.nodesByTestId();
    const cases: readonly [testId: string, role: string, name: string][] = [
      ['parent', 'treeitem', 'src'],
      ['nested', 'treeitem', 'lib'],
      ['badge', 'tab', 'Inbox'],
      ['emoji', 'button', 'Party'],
      ['figure', 'link', 'A cat'],
      ['article', 'link', 'Open story'],
      ['blockquote', 'link', 'Quote'],
      ['address', 'link', '1 Main St'],
      ['note', 'heading', 'Title Aside'],
      ['structure', 'link', 'Read more about it'],
      ['reference', 'button', 'Sent 4'],
      ['nested-table', 'cell', 'Tracking events'],
      ['hidden-figcaption', 'cell', 'ACME Rising'],
    ];
    for (const [testId, role, name] of cases) {
      expect(byTestId.get(testId), testId).toMatchObject({ role, name });
      expect(await locatedTestIds(role, name), name).toEqual([testId]);
    }
  });

  it('names every role accname allows from content, a shadow tree included, and a reset or labelled submit input by its value or default', async () => {
    await page.setContent(`
      <div role="checkbox" aria-checked="false" data-testid="checkbox">Remember me</div>
      <span role="radio" aria-checked="true" data-testid="radio">Monthly</span>
      <div role="switch" aria-checked="false" data-testid="switch">Dark mode</div>
      <table>
        <tr><th data-testid="columnheader">Price</th><th scope="row" data-testid="rowheader">Ada</th><td data-testid="cell">42</td></tr>
      </table>
      <div role="grid"><div role="row" data-testid="row"><div role="gridcell" data-testid="gridcell">A1</div></div></div>
      <x-button role="button" tabindex="0" data-testid="custom-button"><span slot="icon">*</span></x-button>
      <x-label role="button" tabindex="0" data-testid="slotted-button">Slotted</x-label>
      <x-action role="button" tabindex="0" data-testid="closed-slotted-button">Save</x-action>
      <input type="reset" value="Clear" data-testid="reset-value">
      <input type="reset" data-testid="reset-default">
      <input type="submit" data-testid="submit-default">
      <button data-testid="plain">Plain</button>
      <input type="submit" value="Send" data-testid="submit-value">
      <label for="start">Ready?</label> <input type="submit" id="start" value="Start quiz" data-testid="submit-labelled">
      <details><summary data-testid="summary">Advanced options <span role="status">3</span></summary>Body</details>
      <script>
        document.querySelector('x-button').attachShadow({ mode: 'open' }).innerHTML = '<slot name="icon"></slot><span>Custom</span>';
        document.querySelector('x-label').attachShadow({ mode: 'open' }).innerHTML = '<b>[</b><slot></slot><b>]</b>';
        document.querySelector('x-action').attachShadow({ mode: 'closed' }).innerHTML = '<b>[</b><slot></slot><b>]</b>';
      </script>
    `);
    const byTestId = await page.nodesByTestId();
    const cases: readonly [testId: string, role: string, name: string][] = [
      ['checkbox', 'checkbox', 'Remember me'],
      ['radio', 'radio', 'Monthly'],
      ['switch', 'switch', 'Dark mode'],
      ['columnheader', 'columnheader', 'Price'],
      ['rowheader', 'rowheader', 'Ada'],
      ['cell', 'cell', '42'],
      ['row', 'row', 'A1'],
      ['gridcell', 'gridcell', 'A1'],
      ['custom-button', 'button', '* Custom'],
      ['slotted-button', 'button', '[ Slotted ]'],
      ['reset-value', 'button', 'Clear'],
      ['reset-default', 'button', 'Reset'],
      ['submit-default', 'button', 'Submit'],
      ['plain', 'button', 'Plain'],
      ['submit-value', 'button', 'Send'],
      ['submit-labelled', 'button', 'Start quiz'],
    ];
    for (const [testId, role, name] of cases) {
      expect(byTestId.get(testId), testId).toMatchObject({ role, name });
      expect(await locatedTestIds(role, name), name).toEqual([testId]);
    }
    expect(byTestId.get('closed-slotted-button')).toMatchObject({ role: 'button', name: '[ Save ]' });
    expect(byTestId.get('summary')?.name).toBe('Advanced options');
  });
});

describe('label associations', () => {
  it('reads every label once per read, never each control\'s labels, which Chromium finds by walking the whole document', async () => {
    const other = await page.another();
    try {
      const rows = Array.from({ length: 300 }, (_, index) => `<p><input type="checkbox" aria-label="Select ${String(index)}"><button>Details</button></p>`).join('');
      await other.setContent(`
        <label>Filter <input data-testid="filter"></label>
        <labelled-field id="host"></labelled-field>
        ${rows}
        <script>
          document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<label for="code">Code</label><input id="code" data-testid="code">';
        </script>
      `);
      const cdp = other.handle.target(undefined).page;
      await cdp.callFunction(cdp.mainFrame, `function () {
        const counter = { reads: 0 };
        globalThis.counter = counter;
        for (const type of [HTMLInputElement, HTMLButtonElement]) {
          const property = Object.getOwnPropertyDescriptor(type.prototype, 'labels');
          Object.defineProperty(type.prototype, 'labels', {
            configurable: true,
            get() {
              counter.reads += 1;
              return property.get.call(this);
            },
          });
        }
      }`, []);
      const labelled = (await other.readAll({ kind: 'label' })).filter((node) => node.testId !== null);
      expect(labelled.map((node) => [node.testId, node.name])).toEqual([['filter', 'Filter'], ['code', 'Code']]);
      expect((await other.readAll({ kind: 'role', role: 'checkbox' })).filter((node) => node.role === 'checkbox')).toHaveLength(300);
      const reads = (await cdp.callFunction(cdp.mainFrame, 'function () { return globalThis.counter.reads; }', [])).value as number;
      expect(reads).toBe(0);
    } finally {
      await other.close();
    }
  });

  it('reads labels on a page that replaced the global Document or Node, as MooTools and graph libraries do', async () => {
    await page.setContent(`
      <label>Name <input data-testid="name"></label>
      <label for="email">Email</label><input id="email" data-testid="email">
      <script>window.Document = function Document() {}; window.Node = { ELEMENT_NODE: 1 };</script>
    `);
    const { nodes } = await page.on('html', readSemanticsFunction<{ readonly kind: 'all'; readonly maxNodes: number; readonly idSeed: number; readonly filter: { readonly kind: 'label' } }>, {
      testIdAttribute: 'data-testid',
      secureFieldSelector: SECURE_FIELD_SELECTOR,
      mode: { kind: 'all', maxNodes: 10_000, idSeed: 1, filter: { kind: 'label' } },
    });
    expect(nodes.filter((node) => node.testId !== null).map((node) => [node.testId, node.name])).toEqual([['name', 'Name'], ['email', 'Email']]);
  });

  it('reads labels and names in an XHTML document, where tag names are lower case, as in an HTML one', async () => {
    const body = '<label>Country <select data-testid="country"><option>Norway</option><option>Peru</option></select></label>' +
      '<label>Notes <textarea data-testid="notes">typed words</textarea></label>' +
      '<button data-testid="button">one<br/>two</button>';
    const xhtml = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>${body}</body></html>`;
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/xhtml+xml' });
      response.end(xhtml);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await page.goto(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`);
      expect(await page.evaluate(() => document.body.tagName)).toBe('body');
      expect(await page.testIds(labelNode('Country'))).toEqual(['country']);
      expect(await page.testIds(labelNode('Notes'))).toEqual(['notes']);
      expect(await page.testIds(roleNode('button', 'one two'))).toEqual(['button']);
    } finally {
      await page.goto('about:blank');
      server.close();
    }
  });
});
