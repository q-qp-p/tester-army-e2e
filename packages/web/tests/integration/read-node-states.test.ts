import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { flatten, openDomPage, testIdSelector, type DomPage } from '../helpers/dom-page.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage();
});

afterAll(async () => {
  await page?.close();
});

async function disabledByTestId(): Promise<Map<string, boolean>> {
  const { root } = await page.observe();
  return new Map(
    flatten(root)
      .filter((node) => node.testId !== undefined)
      .map((node) => [node.testId!, node.states?.disabled === true]),
  );
}

describe('disabled state', () => {
  it('inherits from a disabled fieldset, except inside its first legend', async () => {
    await page.setContent(`
      <fieldset disabled>
        <legend>Billing <button data-testid="legend-action">Edit</button></legend>
        <label>Card <input data-testid="fenced-input"></label>
        <button data-testid="fenced-button">Pay</button>
        <select data-testid="fenced-select"><option>One</option></select>
        <textarea data-testid="fenced-textarea"></textarea>
        <legend>Second <button data-testid="second-legend-action">Not exempt</button></legend>
      </fieldset>
      <fieldset>
        <legend>Shipping</legend>
        <button data-testid="free-button">Ship</button>
      </fieldset>
      <button data-testid="own-disabled" disabled>Own</button>
      <button data-testid="own-enabled">Enabled</button>
    `);
    const states = await disabledByTestId();
    expect(Object.fromEntries(states)).toEqual({
      'legend-action': false,
      'fenced-input': true,
      'fenced-button': true,
      'fenced-select': true,
      'fenced-textarea': true,
      'second-legend-action': true,
      'free-button': false,
      'own-disabled': true,
      'own-enabled': false,
    });
  });

  it('follows nested fieldsets: an inner legend frees nothing from an outer disabled fieldset', async () => {
    await page.setContent(`
      <fieldset disabled>
        <legend>Outer</legend>
        <fieldset data-testid="inner-fieldset">
          <legend>Inner <button data-testid="inner-legend-action">Still fenced</button></legend>
          <button data-testid="inner-button">Fenced twice</button>
        </fieldset>
      </fieldset>
      <fieldset>
        <legend>Outer open</legend>
        <fieldset disabled>
          <legend>Inner closed <button data-testid="closed-legend-action">Free</button></legend>
          <button data-testid="closed-button">Fenced</button>
        </fieldset>
      </fieldset>
    `);
    const states = await disabledByTestId();
    expect(Object.fromEntries(states)).toMatchObject({
      'inner-legend-action': true,
      'inner-button': true,
      'closed-legend-action': false,
      'closed-button': true,
    });
    states.delete('inner-fieldset');
  });

  it('leaves a disabled fieldset itself and the options of a disabled select enabled', async () => {
    await page.setContent(`
      <fieldset disabled data-testid="fieldset">
        <legend>Billing</legend>
        <select data-testid="fenced-select"><option data-testid="fenced-option">Card</option></select>
      </fieldset>
      <select disabled data-testid="own-select">
        <option data-testid="option-of-disabled">Free</option>
        <optgroup label="Paid" disabled><option data-testid="in-disabled-optgroup">Pro</option></optgroup>
        <option disabled data-testid="own-option">Team</option>
      </select>
    `);
    const states = await disabledByTestId();
    expect(Object.fromEntries(states)).toEqual({
      fieldset: false,
      'fenced-select': true,
      'fenced-option': true,
      'own-select': true,
      'option-of-disabled': false,
      'in-disabled-optgroup': true,
      'own-option': true,
    });
  });

  it('inherits aria-disabled from an ancestor, across a shadow root and through a slot, until an aria-disabled="false" cuts the chain', async () => {
    await page.setContent(`
      <div aria-disabled="true">
        <button data-testid="under-aria">Save</button>
        <div role="group" aria-disabled="false">
          <button data-testid="reenabled">Cancel</button>
        </div>
        <span data-testid="plain-text">Just text</span>
        <x-host data-testid="host"></x-host>
      </div>
      <div role="toolbar" aria-disabled="true" data-testid="own-aria">
        <button data-testid="in-toolbar">Bold</button>
      </div>
      <button data-testid="outside">Outside</button>
      <x-locked><button data-testid="slotted">Slotted</button></x-locked>
      <x-unlocked aria-disabled="true"><button data-testid="slotted-reenabled">Slotted again</button></x-unlocked>
      <script>
        document.querySelector('x-locked').attachShadow({ mode: 'open' }).innerHTML = '<div aria-disabled="true"><slot></slot></div>';
        document.querySelector('x-unlocked').attachShadow({ mode: 'open' }).innerHTML = '<div role="group" aria-disabled="false"><slot></slot></div>';
        const host = document.querySelector('x-host');
        const root = host.attachShadow({ mode: 'open' });
        const button = document.createElement('button');
        button.textContent = 'Shadow';
        button.setAttribute('data-testid', 'in-shadow');
        root.appendChild(button);
      </script>
    `);
    const states = await disabledByTestId();
    expect(Object.fromEntries(states)).toMatchObject({
      'under-aria': true,
      reenabled: false,
      'plain-text': false,
      'in-shadow': true,
      'own-aria': true,
      'in-toolbar': true,
      outside: false,
      slotted: true,
      'slotted-reenabled': false,
    });
    states.delete('host');
  });

  it('inherits aria-disabled by the ARIA role of the descendant, so an editor stays enabled and an image-map link and a datalist do not', async () => {
    await page.setContent(`
      <section role="group" aria-disabled="true" aria-label="Locked settings">
        <div contenteditable data-testid="editor">Draft</div>
        <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" usemap="#regions" width="40" height="40" alt="map">
        <map name="regions"><area href="#uk" alt="UK" coords="0,0,40,40" data-testid="area"></map>
        <input list="cities"><datalist id="cities" data-testid="datalist"><option>London</option></datalist>
      </section>
    `);
    const states = new Map<string, boolean>();
    for (const testId of ['editor', 'area', 'datalist']) {
      states.set(testId, (await page.readNode(testIdSelector(testId))).states.disabled);
    }
    expect(Object.fromEntries(states)).toEqual({ editor: false, area: true, datalist: true });
  });

  it('reads aria-disabled without case sensitivity, on the element and above it, only for roles that take it', async () => {
    await page.setContent(`
      <button data-testid="own" aria-disabled="TRUE">Own</button>
      <div aria-disabled="TrUe"><button data-testid="inherited">Inherited</button></div>
      <div role="group" aria-disabled="FALSE"><button data-testid="cut">Cut</button></div>
      <span aria-disabled="TRUE" data-testid="plain">Plain</span>
      <a aria-disabled="true" data-testid="hrefless">Previous</a>
      <div contenteditable aria-disabled="true" data-testid="editor">Draft</div>
    `);
    const states = await disabledByTestId();
    expect(Object.fromEntries(states)).toMatchObject({ own: true, inherited: true, cut: false, plain: false, hrefless: false, editor: false });
  });
});
