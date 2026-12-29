import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression, TextPattern } from '@e2e-dev/core/engine';
import { querySelectorAllDeep, queryXPath } from '@e2e-dev/dom';
import { call, openHandle, startWorker, testPage, type AnySurface, type AnyWorker, type OpenedHandle } from '../helpers/harness.ts';

const op = call({ timeoutMs: 15_000 });

const byRole = (role: string, name?: string): LocatorExpression => ({
  kind: 'query',
  query: {
    kind: 'role',
    value: { kind: 'string', value: role, exact: true },
    ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }),
  },
});

const rawSelector = (value: string): LocatorExpression => ({ kind: 'custom', type: 'selector', value });

describe('Chromium CDP selector and role-query parity', () => {
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;

  beforeAll(async () => {
    ({ worker } = await startWorker({}));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, op);
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  const setPage = async (html: string, init?: () => void): Promise<void> => {
    const tab = await testPage(handle);
    await tab.setContent(html);
    if (init !== undefined) await tab.evaluate(init);
  };

  const rawIds = async (selector: string): Promise<(string | undefined)[]> =>
    (await handle.locate(rawSelector(selector), op)).map((node) => node.testId);

  const expectIds = async (selector: string, expected: readonly string[]): Promise<void> => {
    expect(await rawIds(selector)).toEqual(expected);
  };

  it('reads a labelled control\'s own content, not its <label>, when its aria-labelledby lists itself', async () => {
    await setPage(`
      <label id="org" for="picker">Organization</label><button role="combobox" id="picker" aria-labelledby="org picker" data-testid="picker">Acme</button>
      <label id="alerts" for="toggle">Notifications</label><button role="switch" id="toggle" aria-labelledby="alerts toggle" aria-checked="false" data-testid="toggle">Off</button>
      <label for="email">Email</label><span id="kind">Work</span><input id="email" aria-labelledby="kind email" placeholder="you@example.test" data-testid="email">
    `);
    const names = async (role: string): Promise<(string | undefined)[][]> =>
      (await handle.locate(byRole(role), op)).map((node) => [node.testId, node.name]);
    expect(await names('combobox')).toEqual([['picker', 'Organization Acme']]);
    expect(await names('switch')).toEqual([['toggle', 'Notifications Off']]);
    await expectIds('role=switch[name="Notifications Off"]', ['toggle']);
    await expectIds('role=textbox[name="Work"]', ['email']);
  });

  it('gives a <section> or <form> with a blank aria-label its landmark role', async () => {
    await setPage(`
      <section aria-label="Groceries" data-testid="named">Milk</section>
      <section aria-label="" data-testid="untitled">Untitled draft</section>
      <form aria-label="" data-testid="tags"><input aria-label="Tag"></form>
      <form aria-label=" " data-testid="colors"><input aria-label="Color"></form>
    `);
    const roleIds = async (role: string): Promise<(string | undefined)[]> =>
      (await handle.locate(byRole(role), op)).map((node) => node.testId);
    expect(await roleIds('region')).toEqual(['named', 'untitled']);
    expect(await roleIds('form')).toEqual(['tags', 'colors']);
  });

  it('reads the text of a label nested in another label of the same control once', async () => {
    await setPage('<label>Notifications <label><input type="checkbox" role="switch" data-testid="alerts"><span>On</span></label></label>');
    await expectIds('role=switch[name="Notifications On"]', ['alerts']);
    expect((await handle.locate(byRole('switch', 'Notifications On'), op)).map((node) => [node.testId, node.name])).toEqual([['alerts', 'Notifications On']]);
  });

  it('filters icons by their own disabled state before reading the surrounding control', async () => {
    await setPage(`
      <label for="q"><span role="img" aria-label="Info" data-testid="label">i</span></label><input id="q" disabled>
      <button disabled><span role="img" aria-label="Save" data-testid="button">icon</span></button>
    `);
    for (const disabled of [false, true]) {
      const matches = await handle.locate({
        kind: 'query',
        query: { kind: 'role', value: { kind: 'string', value: 'image', exact: true }, states: { disabled } },
      }, op);
      expect(matches.map((node) => node.testId)).toEqual(disabled ? [] : ['label', 'button']);
      for (const node of matches) expect(node.states?.disabled).toBe(true);
    }
  });

  it('filters implicit text roles by their own disabled state', async () => {
    await setPage('<button disabled><strong>Save</strong></button>');
    for (const disabled of [false, true]) {
      const matches = await handle.locate({
        kind: 'query',
        query: { kind: 'role', value: { kind: 'string', value: 'strong', exact: true }, states: { disabled } },
      }, op);
      expect(matches).toHaveLength(disabled ? 0 : 1);
    }
  });

  it('matches the checked state of a menu item inside a checked control label', async () => {
    await setPage(`
      <label for="gift"><span role="menuitemcheckbox" aria-checked="false">Wrap</span></label>
      <input type="checkbox" id="gift" checked>
    `);
    const matches = await handle.locate({
      kind: 'query',
      query: { kind: 'role', value: { kind: 'string', value: 'menuitemcheckbox', exact: true }, states: { checked: false } },
    }, op);
    expect(matches).toHaveLength(1);
  });

  it('reads a combobox\'s own content when its ariaLabelledByElements lists itself', async () => {
    await setPage('<span>Region</span><button role="combobox" aria-expanded="false" data-testid="region">West</button>', () => {
      const button = document.querySelector('button')!;
      button.ariaLabelledByElements = [document.querySelector('span')!, button];
    });
    expect((await handle.locate(byRole('combobox'), op)).map((node) => [node.testId, node.name])).toEqual([['region', 'Region West']]);
  });

  it('aligns raw role= disabled states for native controls, options, optgroups, and shadow-isolated fieldsets', async () => {
    await setPage(
      `
        <button disabled data-testid="native">Native</button>
        <div role="button" disabled data-testid="custom">Custom</div>
        <div aria-disabled="true"><button data-testid="desc">Desc</button></div>
        <ul><li aria-disabled="true" data-testid="li">Item</li></ul>
        <select disabled><option data-testid="opt-enabled">Berlin</option><option disabled data-testid="opt-disabled">Paris</option></select>
        <fieldset disabled data-testid="fs"><select><option data-testid="opt-fs-disabled">Rome</option><optgroup label="Fenced" data-testid="og-fs-disabled"><option>Milan</option></optgroup></select></fieldset>
        <fieldset disabled data-testid="fs-shadow"><div id="shadow-fs-host"></div></fieldset>
        <select disabled><optgroup label="Open" data-testid="og-enabled"><option>Oslo</option></optgroup><optgroup label="Closed" disabled data-testid="og-disabled"><option>Lima</option></optgroup></select>
      `,
      () => {
        document.getElementById('shadow-fs-host')!.attachShadow({ mode: 'open' }).innerHTML =
          '<select><option data-testid="opt-shadow-enabled">Tokyo</option></select>';
      },
    );
    await expectIds('role=button[disabled=true]', ['native', 'desc']);
    await expectIds('role=button[disabled=false]', ['custom']);
    await expectIds('role=listitem[disabled=false]', ['li']);
    await expectIds('role=option[name="Berlin"][disabled=false]', ['opt-enabled']);
    await expectIds('role=option[name="Paris"][disabled=true]', ['opt-disabled']);
    await expectIds('role=option[name="Rome"][disabled=true]', ['opt-fs-disabled']);
    await expectIds('role=option[name="Tokyo"][disabled=false]', ['opt-shadow-enabled']);
    await expectIds('role=option[name="Tokyo"][disabled=true]', []);
    await expectIds('role=group[disabled=true][include-hidden]', ['og-fs-disabled', 'og-disabled']);
    await expectIds('role=group[disabled=false][include-hidden]', ['fs', 'fs-shadow', 'og-enabled']);
  });

  it('reads the expanded state of a <details> role=button from its open attribute', async () => {
    await setPage(`
      <details role="button" open data-testid="open"><summary>Hint</summary>Mix blue and yellow.</details>
      <details role="button" data-testid="closed"><summary>Tip</summary>Add white.</details>
    `);
    const expandedIds = async (expanded: boolean): Promise<(string | undefined)[]> =>
      (await handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, states: { expanded } } }, op)).map(
        (node) => node.testId,
      );
    expect(await expandedIds(true)).toEqual(['open']);
    expect(await expandedIds(false)).toEqual(['closed']);
  });

  it('aligns raw role= checked and selected states when the page defines its own getters on the control', async () => {
    await setPage(
      '<input type="checkbox" aria-label="Box" data-testid="box"><select size="2" aria-label="Plan"><option data-testid="basic">Basic</option><option selected data-testid="pro">Pro</option></select>',
      () => {
        Object.defineProperty(document.querySelector('[data-testid=box]'), 'checked', { configurable: true, get: () => true });
        Object.defineProperty(document.querySelector('[data-testid=basic]'), 'selected', { configurable: true, get: () => true });
      },
    );
    expect(await rawIds('role=checkbox[checked=true]')).toEqual([]);
    expect(await rawIds('role=option[selected=true]')).toEqual(['pro']);
  });

  it('reads a button input\'s text from its native value, not a value getter the page defines on it', async () => {
    await setPage('<input type="button" value="Visa ending 1234" data-key="pm_1" data-testid="visa">', () => {
      const visa = document.querySelector<HTMLInputElement>('[data-testid=visa]')!;
      Object.defineProperty(visa, 'value', { configurable: true, get: () => visa.dataset['key'] });
    });
    const byHasText = (hasText: TextPattern): LocatorExpression => ({ kind: 'filter', source: byRole('button'), hasText });
    expect((await handle.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Visa ending 1234', exact: true } } }, op)).map((node) => node.testId)).toEqual(['visa']);
    expect((await handle.locate(byHasText({ kind: 'regexp', source: 'Visa', flags: '' }), op)).map((node) => node.testId)).toEqual(['visa']);
    expect(await handle.locate(byHasText({ kind: 'string', value: 'pm_1', exact: false }), op)).toEqual([]);
    for (const selector of ['text="Visa ending 1234"', 'role=button[name="Visa ending 1234"]']) {
      expect(await rawIds(selector), selector).toEqual(['visa']);
    }
  });

  it('finds a native optgroup by the name its label attribute gives', async () => {
    await setPage(`
      <select multiple aria-label="Sessions">
        <optgroup label="Thursday" data-testid="thursday"><option>Intro</option></optgroup>
        <optgroup label="Friday" data-testid="friday"><option>Intro</option></optgroup>
      </select>
    `);
    expect((await handle.locate(byRole('group', 'Friday'), op)).map((node) => [node.testId, node.name])).toEqual([['friday', 'Friday']]);
    await expectIds('role=group[name="Friday"]', ['friday']);
  });

  it('names a table without a caption by its summary attribute', async () => {
    await setPage(`
      <table summary="Projects" data-testid="projects"><tr><td>Archived</td></tr></table>
      <table summary="Ignored" data-testid="captioned"><caption>Invoices</caption><tr><td>Paid</td></tr></table>
    `);
    expect((await handle.locate(byRole('table', 'Projects'), op)).map((node) => [node.testId, node.name])).toEqual([['projects', 'Projects']]);
    await expectIds('role=table[name="Projects"s]', ['projects']);
    await expectIds('role=table[name="Invoices"s]', ['captioned']);
  });

  it('names a figure whose aria-labelledby target is empty with the empty name, not its figcaption', async () => {
    await setPage('<span id="variant"></span><figure aria-labelledby="variant" data-testid="photo"><img alt="Back view"><figcaption>Trail pack</figcaption></figure>');
    await expectIds('role=figure[name=""]', ['photo']);
    expect((await handle.locate(byRole('figure', ''), op)).map((node) => [node.testId, node.name])).toEqual([['photo', undefined]]);
  });

  it("aligns raw role= names read through aria-labelledby from an svg's desc only when the svg is hidden", async () => {
    await setPage(`
      <button aria-labelledby="hidden-chart" data-testid="hidden-chart-ref">Details</button>
      <svg id="hidden-chart" style="display:none"><desc>Sales</desc><text>Up 20%</text></svg>
      <button aria-labelledby="shown-chart" data-testid="shown-chart-ref">Details</button>
      <svg id="shown-chart" width="10" height="10"><desc>Costs</desc><text>Down 5%</text></svg>
    `);
    await expectIds('role=button[name="Sales Up 20%"s]', ['hidden-chart-ref']);
    await expectIds('role=button[name="Down 5%"s]', ['shown-chart-ref']);
  });

  it('leaves aria-hidden text out of a raw role= name read through aria-labelledby from a slot with assigned content', async () => {
    await setPage('<guest-field><span slot="label">Guest <span aria-hidden="true">*</span></span></guest-field>', () => {
      document.querySelector('guest-field')!.attachShadow({ mode: 'open' }).innerHTML = '<slot name="label" id="label"></slot><input aria-labelledby="label" data-testid="guest">';
    });
    await expectIds('role=textbox[name="Guest"]', ['guest']);
  });

  it('names a cell by the summary of a nested table without a caption', async () => {
    await setPage('<table><tr><td data-testid="report">Summary <table summary="Sales by region"><tr><td>East</td></tr></table></td></tr></table>');
    expect((await handle.locate(byRole('cell', 'Summary Sales by region'), op)).map((node) => [node.testId, node.name])).toEqual([['report', 'Summary Sales by region']]);
    await expectIds('role=cell[name="Summary Sales by region"s]', ['report']);
  });

  it('names a table with an empty caption by that caption, not its title', async () => {
    await setPage(`
      <table title="Unified patch" data-testid="patch"><caption></caption><tr><th scope="row">7</th><td>await backoff(attempt)</td></tr></table>
      <table title="Split patch" data-testid="nocap"><tr><th scope="row">8</th><td>return retry()</td></tr></table>
      <table title="Folded patch" data-testid="folded"><caption hidden></caption><tr><th scope="row">9</th><td>throw error</td></tr></table>
    `);
    expect(await handle.locate(byRole('table', 'Unified patch'), op)).toEqual([]);
    expect((await handle.locate(byRole('table', 'Split patch'), op)).map((node) => [node.testId, node.name])).toEqual([['nocap', 'Split patch']]);
    expect((await handle.locate(byRole('table', 'Folded patch'), op)).map((node) => [node.testId, node.name])).toEqual([['folded', 'Folded patch']]);
    expect((await handle.locate(rawSelector('[data-testid="patch"]'), op)).map((node) => node.name ?? '')).toEqual(['']);
    await expectIds('role=table[name="Unified patch"s]', []);
  });

  it('aligns raw role= names that hold a presentational icon, whose alt and title add nothing', async () => {
    await setPage(`
      <button data-testid="pres-alt"><img role="presentation" alt="icon">Dismiss</button>
      <button data-testid="pres-title"><span role="none" title="Tip"></span>Open</button>
      <button data-testid="pres-global"><img role="none" aria-hidden="false" alt="icon">Close</button>
      <button data-testid="pres-svg"><svg role="presentation" width="10" height="10"><title>Star</title></svg>Save</button>
    `);
    await expectIds('role=button[name="Dismiss"]', ['pres-alt']);
    await expectIds('role=button[name="Open"]', ['pres-title']);
    await expectIds('role=button[name="iconClose"]', ['pres-global']);
    await expectIds('role=button[name="Save"]', ['pres-svg']);
  });

  it('leaves the title of an empty display: contents element slotted into a button out of its name, but keeps the shadow text of a display: contents host', async () => {
    await setPage('<book-trip><span title="Discount" style="display:contents"></span></book-trip><pay-now><b>Pay</b></pay-now><button data-testid="save"><save-label style="display:contents"></save-label></button>', () => {
      document.querySelector('book-trip')!.attachShadow({ mode: 'open' }).innerHTML = '<button data-testid="book">Book <slot></slot></button>';
      document.querySelector('pay-now')!.attachShadow({ mode: 'open' }).innerHTML = '<button data-testid="pay"><span style="display:contents"><slot></slot></span></button>';
      document.querySelector('save-label')!.attachShadow({ mode: 'open' }).innerHTML = 'Save';
    });
    await expectIds('role=button[name="Book"]', ['book']);
    await expectIds('role=button[name="Pay"]', ['pay']);
    expect(await rawIds('role=button[name="Save"]')).toEqual(['save']);
    const named = async (name: string) => (await handle.locate(byRole('button', name), op)).map((node) => [node.testId, node.name]);
    expect(await named('Book')).toEqual([['book', 'Book']]);
    expect(await named('Save')).toEqual([['save', 'Save']]);
  });

  it('leaves out raw role= cells of a presentational row or row group, but not of a table nested in one', async () => {
    await setPage(`
      <table>
        <tr><th scope="col">Item</th><th scope="col">Available</th></tr>
        <tr><td data-testid="coffee">Coffee</td><td data-testid="stock">14</td></tr>
        <tr role="presentation"><td colspan="2">Last synced 09:30</td></tr>
        <tbody role="none"><tr><td>Archived</td></tr></tbody>
        <tr role="presentation"><td><table><tr><td data-testid="nested">Tea</td></tr></table></td></tr>
      </table>
    `);
    await expectIds('role=cell', ['coffee', 'stock', 'nested']);
  });

  it('leaves the text of a visibility: collapse descendant out of a role name', async () => {
    await setPage(`
      <style>.hint::after { content: "Ctrl+O"; visibility: collapse; }</style>
      <div role="menu">
        <div role="menuitem" data-testid="save">Save <kbd style="visibility: collapse">Ctrl+S</kbd></div>
        <div role="menuitem" data-testid="open" class="hint">Open</div>
        <div role="menuitem" data-testid="print">Print <kbd style="display: contents; visibility: collapse">Ctrl+P</kbd></div>
      </div>
      <select id="shipping"><option data-testid="ship" style="visibility: collapse">Ship</option></select>
      <button aria-labelledby="shipping" data-testid="buy">Buy</button>
    `);
    expect((await handle.locate(byRole('menuitem'), op)).map((node) => [node.testId, node.name])).toEqual([
      ['save', 'Save'],
      ['open', 'OpenCtrl+O'],
      ['print', 'Print Ctrl+P'],
    ]);
    expect((await handle.locate(byRole('option', 'Ship'), op)).map((node) => node.testId)).toEqual(['ship']);
    await expectIds('role=menuitem[name="Save"s]', ['save']);
    await expectIds('role=menuitem[name="Print Ctrl+P"s]', ['print']);
    await expectIds('role=button[name="Ship"s]', ['buy']);
  });

  it('aligns raw role= names that any SVG element takes from its child title, not only an <svg>', async () => {
    await setPage(`
      <svg width="100" height="40">
        <g role="button" data-testid="seat"><title>Seat A1</title><rect width="40" height="40"/></g>
        <a href="#b2" data-testid="seat-link"><title>Seat B2</title><rect x="50" width="40" height="40"/></a>
      </svg>
    `);
    await expectIds('role=button[name="Seat A1"]', ['seat']);
    await expectIds('role=link[name="Seat B2"]', ['seat-link']);
    await setPage(`
      <svg width="100" height="40"><a href="#home" data-testid="home-link"><g role="img"><title>Home</title><rect width="40" height="40"/></g></a></svg>
      <svg width="100" height="40"><a href="#back" data-testid="back-link"><g role="group"><title>Back</title><rect width="40" height="40"/></g></a></svg>
    `);
    await expectIds('role=link[name="Home"]', ['home-link']);
    await expectIds('role=link[name="Back"]', ['back-link']);
    await setPage(`
      <svg width="100" height="40"><a href="#x" data-testid="blank-title"><title> </title><title>Second</title><text y="20">Text</text></a></svg>
      <svg width="100" height="40"><foreignObject role="button" data-testid="html-title" width="100" height="40"><title>Bogus</title><span>Go</span></foreignObject></svg>
    `);
    await expectIds('role=link[name=""]', ['blank-title']);
    await expectIds('role=button[name="Go"]', ['html-title']);
  });

  it('names an SVG by the aria-label of its child title', async () => {
    await setPage(`
      <svg role="img" width="100" height="40" data-testid="chart"><title aria-label="Average price">Avg</title><path d="M0 20H100" stroke="green"/></svg>
    `);
    const named = async (name: string): Promise<(string | undefined)[][]> =>
      (await handle.locate(byRole('image', name), op)).map((node) => [node.testId, node.name]);
    expect(await named('Average price')).toEqual([['chart', 'Average price']]);
    expect(await named('Avg')).toEqual([]);
    await expectIds('role=img[name="Average price"s]', ['chart']);
    await expectIds('role=img[name="Avg"s]', []);
  });

  it('names a row by the label of an image button inside it, not its alt', async () => {
    await setPage(`
      <table><tr data-testid="invoice"><td>Invoice</td><td><input type="image" alt="PDF" id="pdf"></td></tr></table>
      <label for="pdf">Download</label>
    `);
    expect((await handle.locate(byRole('row', 'Invoice Download'), op)).map((node) => node.testId)).toEqual(['invoice']);
    await expectIds('role=row[name="Invoice Download"s]', ['invoice']);
  });

  it('leaves a selected option inside a hidden group of an embedded listbox out of a row name', async () => {
    await setPage(`
      <table role="treegrid"><tr data-testid="priority"><td>Priority</td><td><div role="listbox" aria-multiselectable="true">
        <div role="option" aria-selected="true">New</div>
        <div role="group" hidden><div role="option" aria-selected="true">Legacy</div></div>
      </div></td></tr></table>
    `);
    for (const [name, ids] of [['Priority New', ['priority']], ['Priority New Legacy', []]] as const) {
      expect((await handle.locate(byRole('row', name), op)).map((node) => node.testId), name).toEqual(ids);
    }
  });

  it('names a row by the separate lines of a contenteditable cell inside it', async () => {
    await setPage('<table role="treegrid"><tr data-testid="owner"><td>Owner</td><td contenteditable="true">Bob<br>Jones</td></tr></table>');
    expect((await handle.locate(byRole('row', 'Owner Bob Jones'), op)).map((node) => node.testId)).toEqual(['owner']);
    await expectIds('role=row[name="Owner Bob Jones"s]', ['owner']);
    await setPage(`<table role="treegrid">
      <tr data-testid="assignee"><td>Owner</td><td contenteditable="true" aria-label="Assignee">Bob<br>Jones</td></tr>
      <tr data-testid="unassigned"><td>Owner</td><td contenteditable="true" title="Unassigned"></td></tr>
    </table>`);
    expect((await handle.locate(byRole('row'), op)).map((node) => [node.testId, node.name])).toEqual([
      ['assignee', 'Owner Assignee'],
      ['unassigned', 'Owner Unassigned'],
    ]);
    await expectIds('role=row[name="Owner Assignee"s]', ['assignee']);
    await expectIds('role=row[name="Owner Unassigned"s]', ['unassigned']);
  });

  it('aligns raw role= shadow-host accname in default and include-hidden modes', async () => {
    await setPage(
      `
        <x-box id="shadow-btn" role="button" data-testid="shadow-btn">Fallback</x-box>
        <button data-testid="inc-hidden"><span aria-hidden="true">Help</span> FAQ</button>
      `,
      () => {
        document.getElementById('shadow-btn')!.attachShadow({ mode: 'open' }).innerHTML = '<span>Shadow</span>';
      },
    );
    await expectIds('role=button[name="Shadow"]', ['shadow-btn']);
    await expectIds('role=button[name="FallbackShadow"]', []);
    await expectIds('role=button[include-hidden=true][name="FallbackShadow"]', ['shadow-btn']);
    await expectIds('role=button[include-hidden=true][name="Help FAQ"]', ['inc-hidden']);
  });

  it('aligns raw role= row names that hold a custom listbox, a hidden placeholder, a file input, a labelled button, and a hidden labelledby target', async () => {
    await setPage(`
      <table>
        <tr data-testid="cy"><td>Cy</td><td><div role="listbox" aria-label="Plan"><div role="option" aria-selected="true">Pro</div><div role="option">Free</div></div></td></tr>
        <tr data-testid="ben"><td>Ben</td><td><select><option hidden selected>Select plan</option><option>Pro</option></select></td></tr>
        <tr data-testid="ada"><td>Ada</td><td><input type="file" accept=".csv"></td></tr>
        <tr data-testid="dan"><td>Dan</td><td><button id="mail">Send</button></td></tr>
        <tr data-testid="eva"><td>Eva</td><td><span hidden id="hint">Manage</span><button aria-labelledby="hint">Edit</button></td></tr>
      </table>
      <label for="mail">Notify</label>
    `);
    await expectIds('role=row[name="Cy Pro"s]', ['cy']);
    await expectIds('role=row[name="Ben"s]', ['ben']);
    await expectIds('role=row[name="Ada Choose File"s]', ['ada']);
    await expectIds('role=row[name="Dan Notify"s]', ['dan']);
    await expectIds('role=row[name="Eva Edit"s]', ['eva']);
  });

  it('aligns raw role= names that use the value of a text input, select, or slider referenced directly by aria-labelledby', async () => {
    await setPage(`
      <span id="verb">Ship to</span> <input id="city" value="Berlin">
      <button data-testid="ship" aria-labelledby="verb city">Ship</button>
      <span id="speed-label">Delivery</span>
      <select id="speed"><option>Standard</option><option selected>Express</option></select>
      <button data-testid="choose" aria-labelledby="speed-label speed">Choose</button>
      <span id="qty-label">Boxes</span> <input id="qty" type="range" min="1" max="9" value="3">
      <button data-testid="pack" aria-labelledby="qty-label qty">Pack</button>
      <input id="self" data-testid="self" value="Hamburg" aria-labelledby="self verb">
    `);
    await expectIds('role=button[name="Ship to Berlin"s]', ['ship']);
    await expectIds('role=button[name="Delivery Express"s]', ['choose']);
    await expectIds('role=button[name="Boxes 3"s]', ['pack']);
    await expectIds('role=textbox[name="Ship to"s]', ['self']);
  });

  it('aligns raw role= accname descendant exclusions, table/figure captions, aria-owns, block separators, placeholder types, and prohibited roles', async () => {
    await setPage(`
      <style>.show-og[hidden] { display: block !important; }</style>
      <select>
        <optgroup hidden label="Hidden"><option data-testid="opt-hidden">One</option></optgroup>
        <optgroup hidden class="show-og" label="Shown"><option data-testid="opt-shown-override">Override</option></optgroup>
        <option data-testid="opt-vis">Two</option>
        <option data-testid="opt-label" label="Compact layout">Compact</option>
      </select>
      <button data-testid="opt-label-btn">Pick <select><option label="Large" data-testid="opt-label-inner">L</option></select></button>
      <div role="button" data-testid="status-btn">Inbox <span role="status" aria-labelledby="counter">3</span></div><span id="counter">Unread</span>
      <div role="button" data-testid="empty-block">Alpha<div></div>Beta</div>
      <input type="text" placeholder="Hello" data-testid="ph-text">
      <input type="date" placeholder="Hello" data-testid="ph-date">
      <input type="color" placeholder="Hello" data-testid="ph-color">
      <div role="textbox" contenteditable placeholder="Hello" data-testid="ph-editor"></div>
      <strong title="Label" data-testid="prohibited-strong">Word</strong>
      <p aria-label="Label" data-testid="prohibited-p">Para</p>
      <time aria-label="Label" data-testid="prohibited-time">noon</time>
      <button data-testid="note-btn">Inbox <span role="note">3</span></button>
      <button data-testid="tablist-btn">Inbox <span role="tablist">3</span></button>
      <button data-testid="math-btn">Inbox <math><mi>3</mi></math></button>
      <button aria-owns="owned-note" data-testid="owns-note-btn">Mail</button><span id="owned-note" role="note">9</span>
      <div role="button" data-testid="table-cap-btn">Open <table><caption>Q1</caption><tr><td>100</td></tr></table></div>
      <div role="button" data-testid="table-plain-btn">Open <table><tr><td>Report</td></tr></table></div>
      <div role="button" data-testid="table-title-btn">Open <table title="T"><tr><td>Summary</td></tr></table></div>
      <div role="button" data-testid="table-pres-btn">Open <table role="presentation"><caption>Cap</caption><tr><td>Cell</td></tr></table></div>
      <div role="button" data-testid="fig-aria-btn">Open <figure aria-label="Photo"><figcaption>Caption</figcaption></figure></div>
      <div role="button" aria-owns="owned-fig" data-testid="fig-owns-btn">Open <figure id="owned-fig" aria-label="Snap"></figure></div>
    `);
    await expectIds('role=option', ['opt-shown-override', 'opt-vis', 'opt-label', 'opt-label-inner']);
    await expectIds('role=option[name="Compact layout"]', ['opt-label']);
    await expectIds('role=button[name="Pick Large"]', ['opt-label-btn']);
    await expectIds('role=button[name="Inbox Unread"]', ['status-btn']);
    await expectIds('role=button[name="Alpha Beta"]', ['empty-block']);
    await expectIds('role=button[name="AlphaBeta"]', []);
    await expectIds('role=textbox[name="Hello"]', ['ph-text']);
    expect((await handle.locate(byRole('textbox', 'Hello'), op)).map((node) => node.testId)).toEqual(['ph-text']);
    await expectIds('role=strong[name="Label"]', []);
    await expectIds('role=paragraph[name="Label"]', []);
    await expectIds('role=time[name="Label"]', []);
    await expectIds('role=button[name="Inbox"]', ['note-btn', 'tablist-btn', 'math-btn']);
    await expectIds('role=button[name="Inbox 3"]', []);
    await expectIds('role=button[name="Mail"]', ['owns-note-btn']);
    await expectIds('role=button[name="Open Q1"]', ['table-cap-btn']);
    await expectIds('role=button[name="Open Report"]', ['table-plain-btn']);
    await expectIds('role=button[name="Open Summary"]', ['table-title-btn']);
    await expectIds('role=button[name="Open Cap Cell"]', ['table-pres-btn']);
    await expectIds('role=button[name="Open Photo"]', ['fig-aria-btn']);
    await expectIds('role=button[name="Open Snap"]', ['fig-owns-btn']);
  });

  it('names a control from only the figcaption of a figure inside its label or aria-labelledby target', async () => {
    await setPage(`
      <label><input type="radio" name="pay" data-testid="visa"><figure><img alt="Visa logo" width="20" height="10"><figcaption>Visa card</figcaption></figure></label>
      <div role="dialog" aria-labelledby="preview-title" data-testid="preview"><div id="preview-title">Preview <figure>photo.png<figcaption>Screenshot</figcaption></figure></div></div>
      <input aria-label="Password" aria-describedby="strength" data-testid="password"><figure id="strength"><figcaption>Strength <span role="progressbar" aria-valuenow="20">Weak</span></figcaption></figure>
    `);
    await expectIds('role=radio[name="Visa card"]', ['visa']);
    await expectIds('role=dialog[name="Preview Screenshot"]', ['preview']);
    await expectIds('role=textbox[name="Password"s][description="Strength Weak"s]', ['password']);
    expect((await handle.locate(byRole('radio', 'Visa card'), op)).map((node) => [node.testId, node.name])).toEqual([['visa', 'Visa card']]);
    expect((await handle.locate(byRole('dialog', 'Preview Screenshot'), op)).map((node) => node.testId)).toEqual(['preview']);
  });

  it('reads a located element hidden from the accessibility tree with an empty name', async () => {
    await setPage(`
      <header aria-hidden="true"><button data-testid="menu" aria-label="Open menu">=</button></header>
      <div hidden><button data-testid="later" aria-label="Archive">A</button></div>
    `);
    const nameOf = async (value: string) =>
      (await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } }, op)).map((node) => node.name ?? '');
    expect(await nameOf('menu')).toEqual(['']);
    expect(await nameOf('later')).toEqual(['']);
  });

  it('reads a located element whose role prohibits a name with an empty name, not its title', async () => {
    await setPage(`
      <time datetime="2026-12-31" title="December 31" data-testid="due">Dec 31</time>
      <strong title="December 31" data-testid="count">5</strong>
      <div role="generic" title="Draft" data-testid="note">Hi</div>
      <span title="Tooltip" data-testid="tip">i</span>
    `);
    const names = async (...ids: string[]) => {
      const nodes = await Promise.all(ids.map((value) =>
        handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } }, op)));
      return nodes.flat().map((node) => node.name ?? '');
    };
    expect(await names('due', 'count', 'note', 'tip')).toEqual(['', '', '', 'Tooltip']);
  });

  it('aligns raw role= descriptions for an empty error region, a repeated id, a progressbar, and a closed details', async () => {
    await setPage(`
      <p><input aria-label="Code" title="Three capitals" aria-describedby="code-error" data-testid="code"><span id="code-error" role="alert"></span></p>
      <p><input aria-label="Email" aria-describedby="email-error email-error" data-testid="email"><span id="email-error" role="alert">Email required</span></p>
      <p><input aria-label="Password" aria-describedby="strength" data-testid="password"><span id="strength">Strength <span role="progressbar" aria-valuenow="20">Weak</span></span></p>
      <div><input aria-label="Coupon" aria-describedby="rules" data-testid="coupon"><div id="rules"><details><summary>Format</summary>Code <p>Three capitals</p></details></div></div>
      <div><input aria-label="Voucher" aria-describedby="voucher-rules" data-testid="voucher"><div id="voucher-rules" hidden><details><summary>Format</summary>Code <p>Three capitals</p></details></div></div>
    `);
    await expectIds('role=textbox[name="Code"s][description=""s]', ['code']);
    await expectIds('role=textbox[name="Email"s][description="Email required"s]', ['email']);
    await expectIds('role=textbox[name="Password"s][description="Strength Weak"s]', ['password']);
    await expectIds('role=textbox[name="Coupon"s][description="Format"s]', ['coupon']);
    await expectIds('role=textbox[name="Voucher"s][description="Format Code Three capitals"s]', ['voucher']);
  });

  it('aligns raw role= names and descriptions for CSS generated content, a hidden aria-owns target, and labelled or embedded reference targets', async () => {
    await setPage(`
      <style>
        #dismiss { content: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12'/%3E") / "Dismiss"; }
        .published::before { content: "Draft "; display: none; }
        .draft::before { content: "Draft"; display: block; }
        .next::before { content: "\\2192" / "Next"; }
      </style>
      <button id="dismiss" data-testid="dismiss"></button>
      <button class="published" data-testid="published">Invoice PDF</button>
      <button class="draft" data-testid="draft">Invoice report</button>
      <button class="next" data-testid="next"> invoice</button>
      <div role="tablist"><button role="tab" aria-owns="badge" data-testid="tab">Events</button></div>
      <div hidden><span id="badge">10</span></div>
      <label for="tax-info">How tax is calculated</label><button id="tax-info">Tax breakdown</button>
      <input aria-label="Tax rate" aria-describedby="tax-info" data-testid="tax">
      <span id="title">Manage</span>
      <select aria-label="Project" id="project"><option>Sales</option><option selected>Development</option></select>
      <dialog open aria-labelledby="title project" data-testid="dialog">Settings</dialog>
      <input value="Platform" id="platform"><span id="verb">Publish</span>
      <span role="tooltip" id="tip" aria-labelledby="verb platform">Publish Platform</span>
      <button aria-describedby="tip" data-testid="save">Save</button>
      <label for="ref">Native</label><span id="other">Other</span>
      <button id="ref" aria-labelledby="other">Contents</button>
      <button aria-labelledby="ref" data-testid="outer">Fallback</button>
      <label for="self">Native</label><button id="self" aria-labelledby="self">Own text</button>
      <input aria-label="Field" aria-describedby="self" data-testid="field">
      <span id="pin-label">PIN</span><input type="password" role="combobox" id="pin" value="2468">
      <div role="dialog" aria-labelledby="pin-label pin" data-testid="pin-dialog">Unlock</div>
    `);
    await expectIds('role=button[name="Dismiss"s]', ['dismiss']);
    await expectIds('role=button[name="Invoice PDF"s]', ['published']);
    await expectIds('role=button[name="Draft Invoice report"s]', ['draft']);
    await expectIds('role=button[name="Next invoice"s]', ['next']);
    await expectIds('role=tab[name="Events"s]', ['tab']);
    await expectIds('role=textbox[name="Tax rate"s][description="How tax is calculated"s]', ['tax']);
    await expectIds('role=dialog[name="Manage Development"s]', ['dialog']);
    await expectIds('role=button[description="Publish Platform"s]', ['save']);
    await expectIds('role=button[name="Contents"s]', ['outer']);
    await expectIds('role=textbox[description="Own text"s]', ['field']);
    expect(await rawIds('role=dialog[name="PIN 2468"s]')).toEqual([]);
    expect(await rawIds('role=dialog[name="PIN"s]')).toEqual(['pin-dialog']);
  });

  it('reads a located status, alert, or list item by its accessible name, which its text does not give, though the tree shows the text', async () => {
    await setPage(`
      <output data-testid="saved">Changes saved.</output>
      <div role="status" aria-label="Sync" data-testid="sync">Done</div>
      <div role="alert" data-testid="alert">Disk almost full</div>
      <ul><li data-testid="item">Apples</li></ul>
    `);
    const located = async (role: string) => (await handle.locate(byRole(role), op)).map((node) => [node.testId, node.name ?? '']);
    expect(await located('status')).toEqual([['saved', ''], ['sync', 'Sync']]);
    expect(await located('alert')).toEqual([['alert', '']]);
    expect(await located('listitem')).toEqual([['item', '']]);
    const tree = JSON.stringify((await handle.observe({}, op)).root);
    expect(tree).toContain('"name":"Changes saved."');
    expect(tree).toContain('"name":"Apples"');
  });

  it('gives a located field an empty name, not its aria-placeholder or editor placeholder, though the tree shows the placeholder', async () => {
    await setPage(`
      <div contenteditable="true" role="textbox" data-placeholder="Describe" data-testid="editor"><p><br></p></div>
      <div contenteditable="true" placeholder="Reason" data-testid="ce"></div>
      <textarea aria-placeholder="Notes" data-testid="notes"></textarea>
      <input aria-placeholder="Reference" data-testid="ref">
      <input placeholder="Postcode" data-testid="native">
    `);
    const located = (await handle.locate(rawSelector('[data-testid]'), op)).map((node) => [node.testId, node.name ?? '']);
    const unnamed = (await handle.locate(byRole('textbox', ''), op)).map((node) => node.testId);
    expect(unnamed).toEqual(['editor', 'notes', 'ref']);
    expect(located).toEqual([['editor', ''], ['ce', ''], ['notes', ''], ['ref', ''], ['native', 'Postcode']]);
    const tree = JSON.stringify((await handle.observe({}, op)).root);
    expect(tree).toContain('"name":"Describe"');
    expect(tree).toContain('"name":"Notes"');
  });

  it('reads a located file input as "Choose File" and a labelled button input by its value or default, never its label', async () => {
    await setPage(`
      <input type="file" data-testid="file">
      <input type="file" title="Upload essay" data-testid="essay">
      <label for="start">Ready?</label> <input type="submit" id="start" value="Start quiz" data-testid="start">
      <label for="go">Go now</label> <input type="button" id="go" data-testid="go">
      <label for="send">Send it</label> <input type="submit" id="send" data-testid="send">
      <label for="clear">Clear all</label> <input type="reset" id="clear" data-testid="clear">
    `);
    const nameOf = async (value: string) =>
      (await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } }, op)).map((node) => node.name ?? '');
    const buttonIds = async (name: string) => (await handle.locate(byRole('button', name), op)).map((node) => node.testId);
    expect(await buttonIds('Choose File')).toEqual(['file', 'essay']);
    expect(await buttonIds('Start quiz')).toEqual(['start']);
    expect(await nameOf('file')).toEqual(['Choose File']);
    expect(await nameOf('essay')).toEqual(['Choose File']);
    expect(await nameOf('start')).toEqual(['Start quiz']);
    for (const label of ['Go now', 'Send it', 'Clear all']) {
      expect(await buttonIds(label)).toEqual([]);
    }
    expect(await buttonIds('Submit')).toEqual(['send']);
    expect(await buttonIds('Reset')).toEqual(['clear']);
    expect(await nameOf('go')).toEqual(['']);
    expect(await nameOf('send')).toEqual(['Submit']);
    expect(await nameOf('clear')).toEqual(['Reset']);
  });

  it('names a located control by its hidden <label>, <legend>, <figcaption>, or <caption>', async () => {
    await setPage(`
      <label for="email" hidden>Email</label><input id="email" data-testid="email">
      <fieldset data-testid="billing"><legend style="display:none">Billing <span>address</span></legend><input aria-label="Street"></fieldset>
      <fieldset title="Fallback" data-testid="shipping"><legend aria-hidden="true">Shipping</legend><input aria-label="City"></fieldset>
      <figure data-testid="chart"><figcaption style="visibility:hidden">Revenue</figcaption><img alt="Bars" src="data:,"></figure>
      <table data-testid="prices"><caption hidden>Prices</caption><tr><td>1</td></tr></table>
    `);
    const expected = [['email', 'Email'], ['billing', 'Billing address'], ['shipping', 'Shipping'], ['chart', 'Revenue'], ['prices', 'Prices']];
    const located = (await handle.locate(rawSelector('[data-testid]'), op)).map((node) => [node.testId, node.name ?? '']);
    expect(located).toEqual(expected);
  });

  it('leaves an aria-owns target inside a hidden container out of the owner name', async () => {
    await setPage('<div role="tablist"><button role="tab" aria-owns="count" data-testid="tab">Events</button></div><div hidden><span id="count">10</span></div>');
    for (const [name, ids] of [['Events', ['tab']], ['Events10', []]] as const) {
      expect((await handle.locate(byRole('tab', name), op)).map((node) => node.testId), name).toEqual(ids);
    }
  });

  it('leaves text that content-visibility: hidden or a closed <details> does not render out of a role name', async () => {
    await setPage(`
      <button data-testid="appointments">Appointments <span style="content-visibility: hidden; display: inline-block"><span>Loading</span></span></button>
      <details id="copay"><summary>Copay</summary><p>Due on arrival</p></details>
      <button aria-labelledby="edit-copay copay" data-testid="edit"><span id="edit-copay">Edit</span></button>
      <details id="fee"><summary>Fee</summary>Due on arrival</details>
      <button aria-labelledby="edit-fee fee" data-testid="edit-fee"><span id="edit-fee">Edit</span></button>
    `);
    for (const [name, ids] of [['Appointments', ['appointments']], ['Edit Copay', ['edit']], ['Edit Fee', ['edit-fee']]] as const) {
      expect((await handle.locate(byRole('button', name), op)).map((node) => node.testId)).toEqual(ids);
    }
  });

  it('leaves an <output> in a label out of the name the label gives its control', async () => {
    await setPage(`
      <label>Budget <input type="range" value="100" data-testid="budget"> <output>100</output></label>
      <input type="range" aria-labelledby="level" data-testid="level"><output id="level" title="Volume">7</output>
    `);
    expect((await handle.locate(byRole('slider', 'Budget'), op)).map((node) => [node.testId, node.name])).toEqual([['budget', 'Budget']]);
    await expectIds('role=slider[name="Budget"]', ['budget']);
    await expectIds('role=slider[name="Volume"]', ['level']);
  });

  it('aligns anchored regex text matching and shadow-root text suppression', async () => {
    await setPage(
      '<button data-testid="outer">Save <span>or <b data-testid="deep">Save</b> as</span></button><div id="shadow-text" data-testid="shadow-text-host"></div>',
      () => {
        document.getElementById('shadow-text')!.attachShadow({ mode: 'open' }).innerHTML = 'Hello <span>or <b>Hello</b></span>';
      },
    );
    await expectIds('button:text-matches("^Save")', ['outer']);
    await expectIds('text=/^Save/', ['outer', 'deep']);
    await expectIds('#shadow-text:text-is("Hello")', []);
    expect(await rawIds('text:light=/^Hello/')).toEqual([]);
  });

  it('leaves out a shadow host whose shadow root as a whole holds the text', async () => {
    await setPage('<x-price data-testid="price"></x-price><x-note data-testid="note"></x-note>', () => {
      document.querySelector('x-price')!.attachShadow({ mode: 'open' }).innerHTML = '<span>USD </span><b>42.00</b>';
      document.querySelector('x-note')!.attachShadow({ mode: 'open' }).innerHTML = 'Bare note';
    });
    const byText = (value: string, exact: boolean): LocatorExpression => ({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact } } });
    for (const text of ['USD 42.00', 'Bare note']) {
      for (const exact of [true, false]) {
        expect(await handle.locate(byText(text, exact), op), text).toEqual([]);
      }
    }
    await setPage('<div data-testid="outer">Price: <x-price data-testid="host">USD </x-price></div>', () => {
      document.querySelector('x-price')!.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>42';
    });
    const regex = /^(?:Price:.*)?42$/;
    const located = await handle.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'regexp', source: regex.source, flags: regex.flags } } }, op);
    expect(located.map((node) => node.testId)).toEqual(['outer']);
  });

  it('keeps a regex getByText match whose direct children do not match, even when a deeper descendant does', async () => {
    await setPage(
      '<div data-testid="banner">Error: <span>the request failed with <code data-testid="code">Error 500</code></span></div><x-settings data-testid="host">Notifications overview</x-settings>',
      () => {
        document.querySelector('x-settings')!.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot><button>Manage <strong data-testid="strong">Notifications</strong></button>';
      },
    );
    for (const [regex, expected] of [[/^Error/, ['banner', 'code']], [/^Notifications\b/, ['host', 'strong']]] as const) {
      const located = await handle.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'regexp', source: regex.source, flags: regex.flags } } }, op);
      expect(located.map((node) => node.testId)).toEqual(expected);
    }
  });

  it('keeps an or() inside a has filter in document order across an open shadow root, as outside the filter', async () => {
    await setPage('<article data-testid="account"><div id="profile"></div><div data-testid="fallback">No priority</div></article>', () => {
      document.getElementById('profile')!.attachShadow({ mode: 'open' }).innerHTML = '<div data-testid="profile"><span data-testid="vip">Priority</span></div>';
    });
    const byTestId = (value: string, scope?: LocatorExpression): LocatorExpression => ({
      kind: 'query',
      query: { kind: 'testId', value: { kind: 'string', value, exact: true } },
      ...(scope === undefined ? {} : { scope }),
    });
    const preferred: LocatorExpression = { kind: 'index', index: 'first', source: { kind: 'union', left: byTestId('profile'), right: byTestId('fallback') } };
    expect((await handle.locate(preferred, op)).map((node) => node.testId)).toEqual(['profile']);
    expect(await handle.locate({ kind: 'filter', source: byTestId('account'), has: byTestId('vip', preferred) }, op)).toHaveLength(1);
  });

  it('keeps a selector list inside a has filter in document order across an open shadow root, as outside the filter', async () => {
    await setPage('<article data-testid="ticket"><issue-tools></issue-tools><button>Reply</button></article>', () => {
      document.querySelector('issue-tools')!.attachShadow({ mode: 'open' }).innerHTML = '<a href="#">Details</a>';
    });
    const ticket: LocatorExpression = { kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'ticket', exact: true } } };
    const reply = { kind: 'string', value: 'Reply', exact: false } as const;
    const lastReply: LocatorExpression = { kind: 'filter', source: { kind: 'index', index: 'last', source: rawSelector('a,button') }, hasText: reply };
    expect(await handle.locate({ kind: 'filter', source: ticket, has: lastReply }, op)).toHaveLength(1);
  });

  it('aligns raw role= names that hold a nested element listing itself in aria-labelledby', async () => {
    await setPage(`
      <span id="file">Report</span>
      <ul role="menu"><li role="menuitem" data-testid="dl"><a id="action" href="/report" aria-labelledby="action file">Download</a></li><li role="menuitem" data-testid="img"><img id="icon" alt="Download" aria-labelledby="icon file"></li></ul>
    `);
    expect((await handle.locate(byRole('menuitem'), op)).map((node) => [node.testId, node.name])).toEqual([['dl', 'Download Report'], ['img', 'Download Report']]);
    await expectIds('role=menuitem[name="Download Report"s]', ['dl', 'img']);
    await expectIds('role=menuitem[name="Report"s]', []);
  });

  it("lists a scope host's own shadow matches before its slotted children's shadow matches", async () => {
    await setPage('<x-drawer><button data-testid="light">Light</button><x-action></x-action></x-drawer>', () => {
      const drawer = document.querySelector('x-drawer')!;
      drawer.attachShadow({ mode: 'open' }).innerHTML = '<button data-testid="expand">Expand</button><slot></slot>';
      drawer.querySelector('x-action')!.attachShadow({ mode: 'open' }).innerHTML = '<button data-testid="close">Close</button>';
    });
    await expectIds('x-drawer >> button', ['light', 'expand', 'close']);
  });

  it('finds a banner and contentinfo inside an element whose explicit role is not sectioning', async () => {
    await setPage(`
      <div role="feed region"><header data-testid="feed-header">Course updates</header><article>Quiz due</article></div>
      <div role="region" aria-label="Plain"><header data-testid="region-header">Inside region</header></div>
      <section role="tabpanel" aria-label="Dashboard"><header data-testid="tabpanel-header">Account home</header></section>
      <article role="tabpanel" aria-label="Activity"><footer data-testid="tabpanel-footer">Last sign-in: today</footer></article>
    `);
    expect((await handle.locate(byRole('banner'), op)).map((node) => node.testId)).toEqual(['feed-header', 'tabpanel-header']);
    expect((await handle.locate(byRole('contentinfo'), op)).map((node) => node.testId)).toEqual(['tabpanel-footer']);
  });

  it('orders a single-selector :is() like its inner selector across an open shadow root, and a selector list in document order', async () => {
    await setPage('<seat-map></seat-map><button class="seat" data-testid="9a">9A</button>', () => {
      document.querySelector('seat-map')!.attachShadow({ mode: 'open' }).innerHTML = '<button class="seat" data-testid="3a">3A</button>';
    });
    await expectIds(':is(.seat)', ['9a', '3a']);
    await expectIds(':where(.seat):visible', ['9a', '3a']);
    await expectIds(':is(.seat, .berth)', ['3a', '9a']);
    await expectIds(':is(:is(.seat, .berth))', ['3a', '9a']);
  });

  it('keeps a :light() inside :is() or :where() to the light DOM, while the other branches still reach an open shadow root', async () => {
    await setPage('<footer><help-widget></help-widget><a href="#" data-testid="terms">Terms</a><button data-testid="save">Save</button></footer>', () => {
      document.querySelector('help-widget')!.attachShadow({ mode: 'open' }).innerHTML = '<a href="#" data-testid="help">Help</a><button data-testid="chat">Chat</button>';
    });
    await expectIds('footer :is(a, :light(button))', ['help', 'terms', 'save']);
    await expectIds('footer :where(:light(button))', ['save']);
    await expectIds('footer button:is(:light(button))', ['save', 'chat']);
  });

  it('orders layout matches by the last layout pseudo-class, including one inside :is()', async () => {
    await setPage(`
      <style>button, div { display: block; width: 100px; height: 40px }</style>
      <div id="front">Front</div><button data-testid="1a">1A</button><button data-testid="2a">2A</button><div id="exit">Exit</div>
    `);
    await expectIds('button:below(#front):above(#exit)', ['2a', '1a']);
    await expectIds('button:above(#exit):below(#front)', ['1a', '2a']);
    await expectIds(':is(button:above(#exit))', ['2a', '1a']);
    await expectIds('button:is(:above(#exit))', ['2a', '1a']);
    await expectIds(':is(button:above(#exit), span)', ['1a', '2a']);
    await expectIds(':is(:is(button:above(#exit), span))', ['1a', '2a']);
  });

  it("evaluates :nth-match and layout anchors in a :scope selector after >> from the scope's parent, not once per scope", async () => {
    await setPage(`
      <table>
        <tr><td data-testid="rent">Rent</td><td data-testid="rent-amount">$20</td></tr>
        <tr><td data-testid="fee">Fee</td><td data-testid="fee-amount">$2</td></tr>
      </table>
    `);
    await expectIds('tr >> :scope > :nth-match(td, 2)', ['rent-amount']);
    await expectIds('tr >> :is(:scope > :nth-match(td, 2))', ['rent-amount']);
    await expectIds('tr >> :scope > td:below(td:text-is("$20"))', ['fee-amount', 'fee']);
    await expectIds('tr >> :scope > :nth-match(:scope > td, 2)', ['rent-amount', 'fee-amount']);
    await expectIds('tr >> > td:right-of(> td:text-is("Rent"))', ['rent-amount']);
    await expectIds('tr >> > td:right-of(:nth-match(> td:text-is("Rent"), 1))', ['rent-amount']);
    await expectIds('tr >> > :nth-match(td:right-of(> td:text-is("Fee")), 1)', ['fee-amount']);
    await expectIds('tr >> :nth-match(td, 1)', ['rent', 'fee']);
  });

  it('matches a sibling before the scope after >>, but not its parent', async () => {
    await setPage(`
      <section>
        <h2>Pending</h2>
        <article><button data-testid="a100">Review A-100</button></article>
        <article><button data-testid="a101">Review A-101</button></article>
      </section>
    `);
    await expectIds('article >> h2 + :scope > button', ['a100']);
    await expectIds('article >> h2 ~ :scope > button', ['a100', 'a101']);
    await expectIds('article >> section > h2 ~ :scope > button', []);
    await expectIds('article >> body h2 ~ :scope > button', []);
    await expectIds('article >> :is(h2 + :scope) > button', []);
  });

  it('validates CSS syntax up front and accepts empty-prefix non-CSS chains, shorthand quotes, and uppercase pseudo-classes', async () => {
    await setPage(`
      <article data-testid="art">First</article>
      <time data-testid="date">2026-12-03</time>
      <div id="box" data-testid="box"><span data-testid="box-span">Hi</span></div>
      <section data-testid="sec-a"><button>A</button></section>
      <section data-testid="sec-b"><button>B</button></section>
      <button id='"ok"' data-testid="quoted">Yes</button>
      <button id="ok" data-testid="plain">OK</button>
    `);
    await expect(handle.locate(rawSelector('#absent >> css=div['), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(handle.locate(rawSelector('#absent >> :nth-match(div..x, 1)'), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(handle.locate(rawSelector('button:has(div[)'), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expectIds('#absent >> xpath=///[', []);
    await expectIds('#absent >> role=button[bogus=1]', []);
    await expectIds('#absent >> text=/[/', []);
    await expectIds('#absent >> :nth-match(span, 0)', []);
    await expectIds('id="ok"', ['quoted']);
    await expectIds('id=ok', ['plain']);
    await expectIds('article:VISIBLE', ['art']);
    await expectIds('article:HAS-TEXT("First")', ['art']);
    await expectIds('time:text-is("\\32 026-12-03")', ['date']);
    await expectIds('time:has-text("\\32 026")', ['date']);
    await expectIds('article:has-text("Fi\\\nrst")', ['art']);
    await expectIds('time:text-is("2026-\\\r\n12-03")', ['date']);
    await expectIds('text="\\32 026-12-03"', []);
    await expectIds('#box >> :SCOPE', ['box']);
    await expectIds('#box >> :SCOPE > span', ['box-span']);
    await expectIds(':is(:nth-match(span, 1), :nth-match(article, 1))', ['art', 'box-span']);

    const filtered: LocatorExpression = {
      kind: 'filter',
      source: rawSelector('section'),
      has: rawSelector(':NTH-MATCH(button, 1)'),
    };
    expect((await handle.locate(filtered, op)).map((node) => node.testId)).toEqual(['sec-a', 'sec-b']);
  });

  it('handles form controls named ownerDocument across display:contents forms and fallback ARIA role lists in check()', async () => {
    const tab = await testPage(handle);
    await setPage(`
      <form id="empty-shadow-form"></form><input form="empty-shadow-form" name="ownerDocument">
      <form style="display:contents" data-testid="contents-form">Text<input name="ownerDocument"><button data-testid="go">Go</button></form>
      <div id="cb" role="toggle checkbox" aria-checked="false" tabindex="0">Subscribe</div>
      <div id="btn" role="button checkbox" aria-checked="false" tabindex="0">NotCheckbox</div>
    `);
    await tab.evaluate(() => {
      document.getElementById('cb')!.addEventListener('click', (event) => {
        const el = event.currentTarget as HTMLElement;
        el.setAttribute('aria-checked', el.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
      });
    });
    await expectIds('#empty-shadow-form >> form:has(button)', []);
    expect(await rawIds('role=button[name="Go"]')).toEqual(['go']);
    await expectIds('form[data-testid="contents-form"]:visible', ['contents-form']);
    const parentShadowIds = await tab.evaluate(
      `(() => {
        const host = document.createElement('div');
        host.innerHTML = '<form><input name="parentElement"><select><option data-testid="shadow-parent-opt">Choice</option></select></form>';
        document.body.appendChild(host);
        try {
          const querySelectorAllDeep = ${querySelectorAllDeep.toString()};
          const queryXPath = ${queryXPath.toString()};
          return querySelectorAllDeep(host, 'role=option[name="Choice"][disabled=false]', queryXPath).map((el) => el.getAttribute('data-testid'));
        } finally {
          host.remove();
        }
      })()`,
    );
    expect(parentShadowIds).toEqual(['shadow-parent-opt']);

    const [cb] = await handle.locate(byRole('checkbox', 'Subscribe'), op);
    await handle.perform(cb!.ref, { kind: 'check' }, op);
    expect(await tab.evaluate(() => document.getElementById('cb')!.getAttribute('aria-checked'))).toBe('true');
    await handle.perform(cb!.ref, { kind: 'uncheck' }, op);
    expect(await tab.evaluate(() => document.getElementById('cb')!.getAttribute('aria-checked'))).toBe('false');

    const [btn] = await handle.locate(rawSelector('#btn'), op);
    await expect(handle.perform(btn!.ref, { kind: 'check' }, op)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });

  it('reads a checkbox its label draws over no box as hidden, though a role query and the tree still list it', async () => {
    await setPage(`
      <label><input type="checkbox" data-testid="zero" style="appearance:none;width:0;height:0;border:0;margin:0;padding:0"> I agree to the terms</label>
      <label><input type="checkbox" data-testid="clipped" style="position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0)"> Send me updates</label>
    `);
    const located = async (name: string) => (await handle.locate(byRole('checkbox', name), op)).map((node) => [node.testId, node.states?.hidden === true]);
    expect(await located('I agree to the terms')).toEqual([['zero', true]]);
    expect(await located('Send me updates')).toEqual([['clipped', false]]);
    const tree = JSON.stringify((await handle.observe({}, op)).root);
    expect(tree).toContain('"role":"checkbox","name":"I agree to the terms"');
    expect(tree).not.toContain('"hidden":true');
  });

  it('reads XPath, fills, and types on a page that replaced the global Document, as MooTools does', async () => {
    const tab = await testPage(handle);
    await setPage('<input data-testid="name"><ul><li data-testid="a">a</li><li data-testid="b">b</li></ul>', () => {
      Reflect.set(window, 'Document', function Document() {});
    });
    await expectIds('//li', ['a', 'b']);

    const [input] = await handle.locate(rawSelector('[data-testid="name"]'), op);
    await handle.perform(input!.ref, { kind: 'fill', value: 'Ada', sensitive: false }, op);
    await handle.keyboard.type({ text: '!', replace: false }, op);
    expect(await tab.evaluate(() => document.querySelector('input')!.value)).toBe('Ada!');
  });
});
