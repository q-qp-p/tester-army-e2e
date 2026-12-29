import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDomPage, testIdSelector, type DomPage } from '../helpers/dom-page.ts';
import { roleNode } from '../helpers/locators.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage();
});

afterAll(async () => {
  await page?.close();
});

describe('checked and selected', () => {
  it('lists closed-select choices but excludes explicitly hidden options and optgroups', async () => {
    await page.setContent(`
      <select aria-label="Plan">
        <option data-testid="visible" selected value="internal-token">Visible</option>
        <option data-testid="disabled" disabled>Disabled</option>
        <option data-testid="labelled" label="Compact layout">Compact</option>
        <option data-testid="hidden" hidden>Hidden</option>
        <option data-testid="display" style="display:none">No display</option>
        <option data-testid="visibility" style="visibility:hidden">No visibility</option>
        <option data-testid="aria" aria-hidden="true">No aria</option>
        <optgroup hidden label="Hidden group"><option data-testid="group">Hidden group choice</option></optgroup>
        <optgroup style="visibility:hidden" label="Restored group"><option data-testid="restored" style="visibility:visible">Restored</option></optgroup>
      </select>
    `);
    const nodes = await page.nodesByTestId();
    expect(nodes.get('visible')).toMatchObject({ name: 'Visible', states: { selected: true } });
    expect(nodes.get('visible')?.value).toBeUndefined();
    expect(nodes.get('visible')?.states?.hidden).toBeUndefined();
    expect(nodes.get('disabled')).toMatchObject({ name: 'Disabled', states: { disabled: true } });
    expect(nodes.get('labelled')).toMatchObject({ role: 'option', name: 'Compact layout' });
    expect(await page.testIds(roleNode('option', 'Compact layout'))).toEqual(['labelled']);
    expect(nodes.has('restored')).toBe(true);
    expect(nodes.has('visibility')).toBe(true);
    for (const id of ['hidden', 'display', 'aria', 'group']) expect(nodes.has(id)).toBe(false);
    expect((await page.locate(roleNode('option'))).map((node) => node.name)).toEqual(['Visible', 'Disabled', 'Compact layout', 'No visibility', 'Restored']);
  });

  it('lists a checkbox or radio its own label draws over no box as shown, with its checked state', async () => {
    await page.setContent(`
      <style>.shrunk { opacity: 0; width: 0; height: 0; margin: 0; position: absolute }</style>
      <label><input class="shrunk" type="checkbox" data-testid="agree" checked>Agree</label>
      <label><input class="shrunk" type="radio" data-testid="large">Large</label>
      <input class="shrunk" type="checkbox" id="unlabelled" data-testid="hidden-label"><label for="unlabelled" style="display:none">Gone</label>
    `);
    const nodes = await page.nodesByTestId();
    expect(nodes.get('agree')).toMatchObject({ role: 'checkbox', name: 'Agree', states: { checked: true } });
    expect(nodes.get('large')).toMatchObject({ role: 'radio', name: 'Large', states: { checked: false } });
    for (const id of ['agree', 'large']) expect(nodes.get(id)?.states?.hidden).not.toBe(true);
    expect(nodes.has('hidden-label')).toBe(false);
  });

  it('leaves out a box-less control no label of its own draws in a way a tap can click', async () => {
    await page.setContent(`
      <style>.shrunk { opacity: 0; width: 0; height: 0; margin: 0; padding: 0; border: 0; position: absolute }</style>
      <label><input class="shrunk" type="checkbox" data-testid="invisible" style="visibility:hidden">Invisible</label>
      <label><input class="shrunk" type="text" data-testid="text">Name</label>
      <skip-slot><input class="shrunk" type="checkbox" id="skipped" data-testid="skipped"></skip-slot>
      <label for="skipped">Skipped</label>
      <label style="display:contents"><input class="shrunk" type="checkbox" data-testid="contents"><span>Contents</span></label>
      <label><input class="shrunk" type="checkbox" data-testid="link">Accept <a href="#terms">the terms</a></label>
      <label role="button"><input class="shrunk" type="checkbox" data-testid="button-label">Button</label>
      <label role="link"><input class="shrunk" type="checkbox" data-testid="link-label">Link</label>
      <label contenteditable><input class="shrunk" type="checkbox" data-testid="editable-label">Editable</label>
      <script>
        customElements.define('skip-slot', class extends HTMLElement {
          connectedCallback() {
            this.attachShadow({ mode: 'open' }).innerHTML = '<div style="content-visibility:hidden;width:50px;height:50px"><slot></slot></div>';
          }
        });
      </script>
    `);
    const nodes = await page.nodesByTestId();
    for (const id of ['invisible', 'text', 'skipped', 'contents', 'link', 'button-label', 'link-label', 'editable-label']) {
      expect(nodes.has(id), id).toBe(false);
    }
  });

  it('applies the option limit to offered choices after hidden options are excluded and keeps the selected choice', async () => {
    await page.setContent(`<select aria-label="Many choices">${'<option hidden>Excluded</option>'.repeat(60)}${Array.from({ length: 62 }, (_, index) => `<option data-testid="choice-${index}"${index === 61 ? ' selected' : ''}>Choice ${index}</option>`).join('')}</select>`);
    const nodes = await page.nodesByTestId();
    expect(nodes.get('choice-0')?.name).toBe('Choice 0');
    expect(nodes.get('choice-59')?.name).toBe('Choice 59');
    expect(nodes.has('choice-60')).toBe(false);
    expect(nodes.get('choice-61')?.states?.selected).toBe(true);
    expect([...nodes.values()].filter((node) => node.role === 'option')).toHaveLength(61);
    expect(await page.locate(roleNode('option'))).toHaveLength(62);
  });

  it('reads selected boolean values without case sensitivity while native option state wins', async () => {
    await page.setContent(`
      <div role="tablist">
        <button role="tab" aria-selected="TRUE" data-testid="upper">All</button>
        <button role="tab" aria-selected="TrUe" data-testid="mixed">Recent</button>
        <button role="tab" aria-selected="FALSE" data-testid="off">Archived</button>
      </div>
      <select aria-label="Plan" size="3">
        <option data-testid="native-on" selected aria-selected="FALSE">Team</option>
        <option data-testid="native-off" aria-selected="TRUE">Solo</option>
      </select>
      <div role="button" data-testid="embedded">Pick <div role="listbox"><div role="option" aria-selected="TRUE">Chosen</div><div role="option" aria-selected="false">Other</div></div></div>
    `);
    const nodes = await page.nodesByTestId();
    expect(nodes.get('upper')?.states?.selected).toBe(true);
    expect(nodes.get('mixed')?.states?.selected).toBe(true);
    expect(nodes.get('off')?.states?.selected).toBe(false);
    expect(nodes.get('native-on')?.states?.selected).toBe(true);
    expect(nodes.get('native-off')?.states?.selected).toBe(false);
    expect(nodes.get('embedded')?.name).toBe('Pick Chosen');
    expect(await page.testIds(roleNode('tab', undefined, { states: { selected: true } }))).toEqual(['upper', 'mixed']);
    expect(await page.locate(roleNode('button', 'Pick Chosen'))).toHaveLength(1);
  });

  it('reads checked boolean values without case sensitivity while a native control still wins', async () => {
    await page.setContent(`
      <div role="checkbox" aria-checked="TRUE" tabindex="0" data-testid="upper">Remember me</div>
      <div role="switch" aria-checked="TrUe" tabindex="0" data-testid="mixed">Dark mode</div>
      <div role="checkbox" aria-checked="FALSE" tabindex="0" data-testid="off">Newsletter</div>
      <input type="checkbox" aria-checked="FALSE" checked aria-label="Native" data-testid="native">
    `);
    const nodes = await page.nodesByTestId();
    const checked = (testId: string) => nodes.get(testId)?.states?.checked;
    expect(checked('upper')).toBe(true);
    expect(checked('mixed')).toBe(true);
    expect(checked('off')).toBe(false);
    expect(checked('native')).toBe(true);
    expect(await page.testIds(roleNode('checkbox', undefined, { states: { checked: true } }))).toEqual(['upper', 'native']);
    expect(await page.testIds(roleNode('switch', undefined, { states: { checked: true } }))).toEqual(['mixed']);
  });

  it('keeps a range widget\'s value out of the tree, which the model and recordings read', async () => {
    await page.setContent('<div role="slider" aria-label="Volume" aria-valuenow="50" tabindex="0" data-testid="volume" style="width:100px;height:10px"></div>');
    const nodes = await page.nodesByTestId();
    expect(nodes.get('volume')?.role).toBe('slider');
    expect(nodes.get('volume')?.value).toBeUndefined();
  });

  it('excludes uppercase hidden subtrees from observations and names but reads hidden references whole', async () => {
    await page.setContent(`
      <div aria-hidden="TRUE"><button data-testid="hidden" aria-hidden="false">Hidden action</button></div>
      <button data-testid="save">Save<span aria-hidden="TrUe"> decoration</span></button>
      <button data-testid="shown" aria-hidden="FALSE">Shown</button>
      <button data-testid="referenced" aria-labelledby="reference">Fallback</button>
      <div aria-hidden="TRUE"><span id="reference">Label <i style="display:none">whole</i></span></div>
    `);
    const nodes = await page.nodesByTestId();
    expect(nodes.has('hidden')).toBe(false);
    expect(nodes.get('save')?.name).toBe('Save');
    expect(nodes.get('shown')?.name).toBe('Shown');
    expect(nodes.get('referenced')?.name).toBe('Label whole');
    expect(await page.locate(roleNode('button', 'Save'))).toHaveLength(1);
    expect(await page.locate(roleNode('button', 'Hidden action'))).toHaveLength(0);
    expect(await page.locate(roleNode('button', 'Label whole'))).toHaveLength(1);
  });

  it('reads a native checkbox, radio, and option from the control even when a stale aria attribute disagrees', async () => {
    await page.setContent(`
      <input type="checkbox" data-testid="stale-off" aria-checked="false" checked aria-label="Stale off">
      <input type="checkbox" data-testid="stale-on" aria-checked="true" aria-label="Stale on">
      <input type="radio" name="r" data-testid="radio-stale-off" aria-checked="false" checked aria-label="Radio stale off">
      <input type="radio" name="r2" data-testid="radio-stale-on" aria-checked="true" aria-label="Radio stale on">
      <input type="checkbox" data-testid="plain-on" checked aria-label="Plain on">
      <input type="checkbox" data-testid="plain-off" aria-label="Plain off">
      <div role="checkbox" aria-checked="true" data-testid="aria-on" tabindex="0">Aria on</div>
      <div role="switch" aria-checked="false" data-testid="aria-off" tabindex="0">Aria off</div>
      <select data-testid="select" aria-label="Plan" size="3">
        <option data-testid="option-stale-off" aria-selected="false" selected>Team</option>
        <option data-testid="option-stale-on" aria-selected="true">Solo</option>
      </select>
      <div role="tablist"><button role="tab" aria-selected="true" data-testid="tab">All</button></div>
    `);
    const nodes = await page.nodesByTestId();
    const checked = (testId: string) => nodes.get(testId)?.states?.checked;
    const selected = (testId: string) => nodes.get(testId)?.states?.selected;

    expect(checked('stale-off')).toBe(true);
    expect(checked('stale-on')).toBe(false);
    expect(checked('radio-stale-off')).toBe(true);
    expect(checked('radio-stale-on')).toBe(false);
    expect(checked('plain-on')).toBe(true);
    expect(checked('plain-off')).toBe(false);
    expect(checked('aria-on')).toBe(true);
    expect(checked('aria-off')).toBe(false);
    expect(selected('option-stale-off')).toBe(true);
    expect(selected('option-stale-on')).toBe(false);
    expect(selected('tab')).toBe(true);
  });
});

describe('a checkable control\'s value', () => {
  it('reads the value attribute, `on` by default, whatever the checked state', async () => {
    await page.setContent(`
      <input type="checkbox" data-testid="default-on" checked aria-label="Default on">
      <input type="checkbox" data-testid="default-off" aria-label="Default off">
      <input type="checkbox" data-testid="custom" value="yes" aria-label="Custom">
      <input type="radio" name="plan" data-testid="radio" value="monthly" aria-label="Monthly">
      <input type="radio" name="plan" data-testid="radio-default" aria-label="Default radio">
    `);
    const testIds = ['default-on', 'default-off', 'custom', 'radio', 'radio-default'];
    const values = await Promise.all(
      testIds.map(async (id) => (await page.readNode(testIdSelector(id))).value),
    );
    expect(values).toEqual(['on', 'on', 'yes', 'monthly', 'on']);
    const nodes = await page.nodesByTestId();
    expect(testIds.map((testId) => nodes.get(testId)?.value)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});

describe('an ARIA text widget\'s value', () => {
  it('reads a combobox, textbox, or searchbox that is no native control by the value Chromium reports', async () => {
    await page.setContent(`
      <div role="combobox" tabindex="0" data-testid="combobox" aria-label="Country"><img alt="Flag"> Japan<span hidden>Canada</span></div>
      <div role="textbox" data-testid="textbox" aria-label="Notes">line1<br>line2</div>
      <div role="searchbox" data-testid="searchbox" aria-label="Query">query</div>
    `);
    const values = await Promise.all(
      ['combobox', 'textbox', 'searchbox'].map(async (id) => (await page.readNode(testIdSelector(id))).value),
    );
    expect(values).toEqual(['Flag Japan', 'line1\nline2', 'query']);
  });
});

describe('a label or a button around a control', () => {
  it('reads a nested value widget before its enclosing radio', async () => {
    await page.setContent(`
      <div role="radio" aria-checked="true" tabindex="0">
        Plan A <meter data-testid="usage" max="10" value="3"></meter>
        <span role="slider" aria-valuenow="5" data-testid="limit"></span>
        <span role="combobox" data-testid="country">Japan</span>
      </div>
      <button disabled><meter data-testid="capacity" max="10" value="6"></meter></button>
    `);
    for (const [id, value] of [['usage', '3'], ['limit', '5'], ['country', 'Japan']] as const) {
      const node = await page.readNode(testIdSelector(id));
      expect(node.states.checked, id).toBe(true);
      expect(node.value, id).toBe(value);
    }
    const meter = await page.readNode(testIdSelector('capacity'));
    expect(meter.states.disabled).toBe(true);
    expect(meter.value).toBe('6');
  });

  it('reads the value and states of the control it stands for', async () => {
    await page.setContent(`
      <label data-testid="quantity">Quantity <input type="number" value="4" readonly></label>
      <label data-testid="gift"><input type="checkbox" checked disabled> Gift</label>
      <label data-testid="password">Password <input type="password" value="hunter2"></label>
      <button disabled><span data-testid="save">Save</span></button>
      <button role="checkbox"><span data-testid="flag">Flag question</span></button>
      <label>Plan <select><option>Any</option><option data-testid="sold-out" disabled>Sold out</option></select></label>
      <label><input type="checkbox" checked><span role="switch checkbox" aria-checked="false"><span data-testid="switch">Dark</span></span></label>
      <div role="switch" aria-checked="false" aria-disabled="true" tabindex="0"><span data-testid="bluetooth">Bluetooth</span></div>
      <label role="switch" aria-checked="true" data-testid="sms"><input type="checkbox" disabled hidden>SMS reminders</label>
      <label>Country <div role="combobox" tabindex="0" data-testid="country">Japan</div><input value="Other"></label>
    `);
    const read = async (testId: string) => {
      const { value, states } = await page.readNode(testIdSelector(testId));
      return { value, checked: states.checked, disabled: states.disabled, readonly: states.readonly };
    };
    expect(await read('quantity')).toEqual({ value: '4', checked: null, disabled: false, readonly: true });
    expect(await read('gift')).toEqual({ value: 'on', checked: true, disabled: true, readonly: false });
    expect((await read('password')).value).toBeNull();
    expect(await read('save')).toEqual({ value: null, checked: null, disabled: true, readonly: null });
    expect((await read('flag')).checked).toBe(false);
    expect(await read('sold-out')).toEqual({ value: null, checked: null, disabled: true, readonly: null });
    expect(await read('bluetooth')).toMatchObject({ checked: null, disabled: false });
    expect(await read('sms')).toMatchObject({ checked: false, disabled: true });
    expect((await read('switch')).checked).toBe(true);
    expect((await read('country')).value).toBe('Japan');
  });
});

describe('a control adopted from another frame', () => {
  it('reads its value and checked or selected state, though it keeps that frame\'s prototypes', async () => {
    await page.setContent(`
      <iframe></iframe><form></form>
      <script>
        const source = document.querySelector('iframe').contentDocument;
        source.body.innerHTML = '<input data-testid="driver" value="Sam"><input type="checkbox" data-testid="agree" checked>'
          + '<select data-testid="plan"><option>Solo</option><option data-testid="team" selected>Team</option></select>';
        window.adoptedControls = [...source.body.querySelectorAll('*')];
        document.querySelector('form').append(...source.body.children);
      </script>
    `);
    expect(await page.evaluate(() => Array.from(document.querySelectorAll('form [data-testid]')).filter((el) => el instanceof HTMLElement).length)).toBe(0);
    const read = (testId: string) => page.readNode(testIdSelector(testId));
    expect((await read('driver')).value).toBe('Sam');
    expect((await read('agree')).states.checked).toBe(true);
    expect((await read('plan')).value).toBe('Team');
    expect((await read('team')).states.selected).toBe(true);
  });
});
