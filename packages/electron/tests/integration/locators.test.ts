import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { describe, it } from 'vitest';
import type { EngineCall, EngineEvent } from '@e2e-dev/core/engine';
import { electron } from '@e2e-dev/electron/engine';
import { expect } from 'e2e';
import { launchApp, oneWindow, REFUSAL_WAIT, tempFolder } from './app.ts';
import { electronBinary } from './electron-binary.ts';

describe('locators', () => {
  it('finds fields and buttons on a page whose forms have fields named hasAttribute or children', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <form><input name="hasAttribute"></form>
      <canvas><form><input name="hasAttribute"></form></canvas>
      <div hidden><canvas><form><input name="hasAttribute"></form></canvas></div>
      <label>Search<input data-testid="Search" placeholder="Search" value="Kyoto"></label>
      <form><input name="children" aria-label="Children"><button>Submit</button></form>
      <button>Save</button>
      <iframe></iframe><div id="adopted"></div>
      <script>
        const source = document.querySelector('iframe').contentDocument;
        source.body.innerHTML = '<input value="Osaka">';
        window.adopted = source.body.firstChild;
        document.getElementById('adopted').append(window.adopted);
      </script>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByDisplayValue('Osaka')).toHaveCount(1);
    await expect(screen.locator('body').getByDisplayValue('Osaka')).toHaveCount(1);
    for (const search of [screen.getByTestId('Search'), screen.getByPlaceholder('Search'), screen.getByLabel('Search'), screen.getByDisplayValue('Kyoto'), screen.locator('body').getByDisplayValue('Kyoto')]) {
      await expect(search).toHaveCount(1);
      await expect(search).toHaveRole('textbox');
    }

    await expect(screen.getByText('Save')).toHaveRole('button');
    await expect(screen.getByRole('button', { name: 'Submit' })).toHaveCount(1);
    expect(await screen.tree()).toContain('button "Save"');
  });

  it('fails a role query in a window with more than 50,000 elements, counting ones the accessibility tree leaves out', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><button>First</button><div aria-hidden="true"></div><button>Last</button>`));
    await context.app.open();
    const { screen } = context;

    await screen.evaluate(() => document.querySelector('[aria-hidden]')?.append(...Array.from({ length: 50_001 }, () => document.createElement('div'))));

    const failure = await screen.getByRole('button', { name: 'First' }).tap(REFUSAL_WAIT).then(() => undefined, (error: unknown) => error);

    expect(inspect(failure)).toContain('the window was read only in part (more than 50000 elements)');
  });

  it('fails a CSS query that matches 150,000 elements with the large-window error', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><ul></ul>`));
    await context.app.open();
    const { screen } = context;

    const listBottom = await screen.evaluate(() => {
      const items = document.createDocumentFragment();
      for (let index = 0; index < 150_000; index += 1) items.append(document.createElement('li'));
      const list = document.querySelector('ul');
      list?.append(items);
      return list?.getBoundingClientRect().bottom ?? 0;
    });
    expect(listBottom).toBeGreaterThan(0);

    const failure = await screen.locator('li').first().tap(REFUSAL_WAIT).then(() => undefined, (error: unknown) => error);

    expect(inspect(failure)).toContain('the window was read only in part (more than 50000 elements)');
  });

  it('leaves a control under aria-hidden out of role queries, while text and CSS locators still find it', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <div aria-hidden="true"><button id="copy">Save</button></div>
      <button>Save</button>
      <div aria-hidden="TRUE"><span id="host"></span></div>
      <div id="component"><button>Slotted</button></div>
      <button>Outside</button>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button>Inner</button>';
        document.getElementById('component').attachShadow({ mode: 'open' }).innerHTML = '<div aria-hidden="true"><slot></slot></div>';
      </script>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('button')).toHaveText(['Save', 'Outside']);
    await expect(screen.getByRole('button', { name: 'Inner' })).toHaveCount(0);
    await expect(screen.locator('[aria-hidden="true"]').getByRole('button')).toHaveCount(0);

    await expect(screen.getByText('Save')).toHaveCount(2);
    await expect(screen.locator('#copy')).toBeVisible();
    await expect(screen.locator('#copy')).toHaveRole('button');
    await expect(screen.locator('#component button')).toHaveText('Slotted');
  });

  it('filters icons by their own disabled state and reads a meter inside a radio', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <label for="q"><span role="img" aria-label="Info">i</span></label><input id="q" disabled>
      <button disabled><span role="img" aria-label="Save">icon</span></button>
      <div role="radio" aria-checked="true"><meter data-testid="usage" max="10" value="3"></meter></div>`));
    await context.app.open();
    const { screen } = context;

    expect(await screen.getByRole('img').count()).toBe(2);
    expect(await screen.getByRole('img', { disabled: false }).count()).toBe(2);
    expect(await screen.getByRole('img', { disabled: true }).count()).toBe(0);
    expect(await screen.locator('button').getByRole('img', { disabled: false }).isDisabled()).toBe(true);
    expect(await screen.getByTestId('usage').inputValue()).toBe('3');
  });

  it('matches a heading level only where the page states one', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><div role="heading">Bare</div><div role="heading" aria-level="2">Stated</div><h2>Tag</h2>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('heading', { level: 2 })).toHaveText(['Stated', 'Tag']);
  });

  it('lists role matches in the same order as CSS matches around a shadow host', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <div id="host"><button>light</button></div>
      <button>after</button>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<slot></slot><button>shadow</button>';
      </script>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('button')).toHaveText(['light', 'shadow', 'after']);
    await expect(screen.locator('button')).toHaveText(['light', 'shadow', 'after']);
  });

  it('hides a checkbox drawn by its label when an ancestor has display: none or hidden', async () => {
    const box = 'style="position: absolute; width: 0; height: 0; margin: 0; border: 0; padding: 0"';
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <label for="drawn">Drawn</label><input type="checkbox" id="drawn" ${box}>
      <label for="gone">Gone</label><div style="display: none"><input type="checkbox" id="gone" ${box}></div>
      <label for="unlisted">Unlisted</label><div hidden><span><input type="checkbox" id="unlisted" ${box}></span></div>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.getByRole('checkbox')).toHaveCount(1);
    await expect(screen.getByRole('checkbox')).toHaveAccessibleName('Drawn');
    await expect(screen.locator('#gone')).toHaveCount(1);
    await expect(screen.locator('#gone')).toBeHidden();
    await expect(screen.locator('#unlisted')).toHaveCount(1);
    await expect(screen.locator('#unlisted')).toBeHidden();
  });

  it('finds elements that a page never shows, such as head title and meta, table columns, and canvas fallback content, by CSS or test id', async () => {
    await using context = await launchApp(oneWindow(`<html><head><title>Invoices</title><meta name="theme-color" content="#123456"></head><body>
      <table><colgroup><col data-testid="amount"></colgroup><tr><td>1</td></tr></table>
      <canvas><button id="fallback">Redraw</button></canvas>
      </body></html>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.locator('head > title')).toHaveText('Invoices');
    await expect(screen.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#123456');
    await expect(screen.getByTestId('amount')).toHaveCount(1);
    await expect(screen.locator('#fallback')).toHaveCount(1);
    await expect(screen.getByText('Invoices')).toHaveCount(0);
  });

  it('reports that the page\'s html element is in the viewport', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><p>Text</p>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.locator('html')).toBeInViewport();
  });

  it('matches a CSS locator in the document and in open and script-attached closed shadow roots, one root at a time', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <p class="hit">document</p>
      <div id="host"></div>
      <div><template shadowrootmode="closed"><p class="hit">declared closed</p></template></div>
      <script>
        const root = document.getElementById('host').attachShadow({ mode: 'open' });
        root.innerHTML = '<p class="hit">open</p><div id="nested"></div>';
        root.getElementById('nested').attachShadow({ mode: 'open' }).innerHTML = '<p class="hit">nested open</p>';
        document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' }).innerHTML = '<p class="hit">closed</p>';
      </script>`));
    await context.app.open();
    const { screen } = context;

    await screen.evaluate(() => {
      document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' }).innerHTML = '<p class="hit">closed later</p>';
    });

    expect((await screen.locator('.hit').allTextContents()).toSorted()).toEqual(['closed', 'closed later', 'document', 'nested open', 'open']);
    await expect(screen.locator('#host .hit')).toHaveCount(0);
  });

  it('reports how much of an element a clipping scroller leaves in the viewport', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <body style="margin: 0">
        <div style="width: 100px; height: 100px; overflow: hidden; position: relative">
          <div id="half" style="width: 100px; height: 100px; margin-top: 50px"></div>
          <div id="scrolled-out" style="width: 100px; height: 50px; margin-top: 500px"></div>
          <div id="fixed" style="position: fixed; left: 0; top: 0; width: 10px; height: 10px"></div>
        </div>
        <div id="below" style="margin-top: 5000px; width: 10px; height: 10px"></div>
        <span id="boxless" style="display: none">N</span>
      </body>`));
    await context.app.open();
    const { screen } = context;

    await expect(screen.locator('#half')).toBeInViewport({ ratio: 0.5 });
    await expect(screen.locator('#half')).not.toBeInViewport({ ratio: 0.6 });
    await expect(screen.locator('#fixed')).toBeInViewport({ ratio: 1 });
    await expect(screen.locator('#scrolled-out')).not.toBeInViewport();
    await expect(screen.locator('#below')).not.toBeInViewport();
    await expect(screen.locator('#boxless')).not.toBeInViewport();
  });

  it('reads a window on a local file outside the app for a test, the agent, and the trace', async () => {
    const projectRoot = tempFolder();
    mkdirSync(path.join(projectRoot, 'app'));
    writeFileSync(path.join(projectRoot, 'outside.html'), '<title>Outside</title><h1>Outside heading</h1>');
    writeFileSync(path.join(projectRoot, 'app', 'index.html'), '<title>Inside</title><h1>Inside heading</h1>');
    writeFileSync(path.join(projectRoot, 'app', 'package.json'), JSON.stringify({ name: 'electron-test', main: 'main.js' }));
    writeFileSync(path.join(projectRoot, 'app', 'main.js'), `const { app, BrowserWindow } = require('electron');
      app.whenReady().then(async () => {
        await new BrowserWindow({ show: false }).loadFile('index.html');
        await new BrowserWindow({ show: false }).loadFile(${JSON.stringify(path.join(projectRoot, 'outside.html'))});
      });`);

    const { signal } = new AbortController();
    const events: EngineEvent[] = [];
    const runtime = await electron({ app: { appPath: 'app' }, executablePath: electronBinary() }).start?.({ projectRoot, headed: false, signal, onEvent: () => undefined });

    try {
      const handle = await runtime?.launch({ signal, traced: true, onEvent: (event) => events.push(event) });
      const call: EngineCall = { signal, timeoutMs: 20_000, origin: 'test' };
      await handle?.openApp?.(undefined, call);

      const headings = async (screenId: string | undefined, origin: EngineCall['origin']) => {
        const nodes = await handle?.locate?.(
          { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } },
          { ...call, origin, ...(screenId === undefined ? {} : { screenId }) },
        );

        return nodes?.map((node) => node.name);
      };

      await expect.poll(async () => (await handle?.screens?.list(call))?.screens.length).toBe(2);
      const [inside, outside] = (await handle?.screens?.list(call))?.screens ?? [];

      await expect.poll(() => headings(outside?.id, 'test')).toEqual(['Outside heading']);
      expect(await headings(outside?.id, 'agent')).toEqual(['Outside heading']);
      expect(await headings(inside?.id, 'agent')).toEqual(['Inside heading']);

      const traced = JSON.stringify(events.filter((event) => event.type === 'snapshot'));
      expect(traced).toContain('Inside heading');
      expect(traced).toContain('Outside heading');
    } finally {
      await runtime?.dispose({ signal });
    }
  });
});
