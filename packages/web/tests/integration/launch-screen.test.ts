import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { launch, prepare, secrets } from '@e2e-dev/core';
import { ChromiumWorker } from '../../src/chromium/worker.ts';
import { surfaceOf, web } from '../../src/engine.ts';
import { closeRemoteChrome, launchRemoteChrome } from '../helpers/cdp-host.ts';

const TIMEOUT_MS = 1_500;
const AT_TIMEOUT_MS = TIMEOUT_MS - 50;

describe('a web context launch() opened', { timeout: 60_000 }, () => {
  let server: Server;
  let url = '';

  beforeAll(async () => {
    let loaded = false;
    let releases = 0;
    const held: ServerResponse[] = [];
    const release = () => {
      while (releases > 0 && held.length > 0) {
        releases -= 1;
        held.shift()!.end();
      }
    };
    server = createServer((request, response) => {
      if (request.url === '/empty' || request.url === '/empty?token=PRIVATE') return void response.writeHead(204).end();
      if (request.url === '/held') {
        held.push(response);
        return release();
      }
      if (request.url === '/release') {
        releases += 1;
        release();
        return void response.writeHead(204).end();
      }
      if (request.url === '/download') return void response.writeHead(200, { 'Content-Disposition': 'attachment; filename="report.csv"' }).end('a,b');
      if (request.url === '/hangs') return;
      if (request.url === '/hangs-on-reload') {
        if (loaded) return;
        loaded = true;
      }
      response.setHeader('content-type', 'text/html; charset=utf-8');
      if (request.url === '/stalled') {
        response.end('<title>Ready</title><img src="/hangs">');
        return;
      }
      if (request.url === '/cell-editor') {
        response.end(`<!doctype html><div role="row"><div role="gridcell" id="price" tabindex="0">12</div><div role="gridcell" id="qty" tabindex="-1">5</div></div><script>
          price.addEventListener('focus', () => { const field = document.createElement('input'); field.value = price.textContent; price.replaceChildren(field); field.select(); }, { once: true });
          price.onkeydown = (event) => { if (event.target === price && event.key === 'ArrowRight') qty.focus(); };
        </script>`);
        return;
      }
      if (request.url === '/lazy-editor' || request.url === '/lazy-editor?microtask' || request.url === '/lazy-editor?date') {
        response.end(`<!doctype html><label>Formula bar <input ${request.url.endsWith('?date') ? 'type="date"' : 'value="Total"'}></label><script>
          const original = document.querySelector('input');
          const upgrade = () => {
            const upgraded = original.cloneNode();
            upgraded.value = original.value;
            original.replaceWith(upgraded);
            upgraded.focus();
          };
          original.addEventListener('focus', ${request.url.endsWith('?microtask') ? '() => queueMicrotask(upgrade)' : 'upgrade'}, { once: true });
        </script>`);
        return;
      }
      if (request.url === '/checkout') {
        response.end(`<!doctype html><label>Tip <input id="tip"></label><div id="slot"><iframe src="/pay"></iframe></div><script>
          tip.onchange = () => { slot.innerHTML = '<iframe src="/pay"></iframe>'; };
        </script>`);
        return;
      }
      if (request.url === '/checkout?cross-site') {
        const pay = `http://localhost:${request.socket.localPort}/pay`;
        response.end(`<!doctype html><label>Tip <input id="tip"></label><div id="slot"><iframe src="${pay}?held"></iframe></div><script>
          tip.onchange = () => { slot.innerHTML = '<iframe src="${pay}"></iframe>'; fetch('/release'); };
        </script>`);
        return;
      }
      if (request.url === '/pay' || request.url === '/pay?held') {
        response.end(`<!doctype html><label>Card number <input></label><script>
          if (location.search === '?held') addEventListener('focusin', () => { const held = new XMLHttpRequest(); held.open('GET', '/held', false); held.send(); });
        </script>`);
        return;
      }
      if (request.url === '/rebuilt-editor' || request.url === '/rebuilt-editor?microtask') {
        const rebuild = "this.innerHTML = 'Before <b>New</b> after'";
        response.end(`<!doctype html><div contenteditable onfocus="${request.url.endsWith('?microtask') ? `queueMicrotask(() => { ${rebuild} })` : rebuild}">Before <b>Old</b> after</div>`);
        return;
      }
      if (request.url === '/placeholder-field') {
        response.end(`<!doctype html><input id="temp" placeholder="Add item" onfocus="const field = document.createElement('input'); field.id = 'sku'; this.replaceWith(field); field.focus();">`);
        return;
      }
      if (request.url === '/equation') {
        response.end(`<!doctype html><math tabindex="0" aria-label="Formula"><mi>x</mi></math><label hidden>Formula input <input value="x"></label><script>
          document.querySelector('math').onkeydown = (event) => { if (event.key === 'Enter') { document.querySelector('label').hidden = false; document.querySelector('input').focus(); } };
        </script>`);
        return;
      }
      if (request.url === '/search-popover') {
        response.end(`<!doctype html><input id="proxy" aria-label="Search cards" readonly>
          <div id="popup" popover="manual"><label>Search query <input id="search"></label></div><script>
          proxy.onfocus = () => { popup.showPopover(); search.focus(); };
        </script>`);
        return;
      }
      if (request.url === '/grid-editor') {
        response.end(`<!doctype html><div role="gridcell" id="price" tabindex="0">12</div><script>
          price.onfocus = () => { const field = document.createElement('input'); field.value = price.textContent; price.replaceWith(field); field.select(); };
        </script>`);
        return;
      }
      response.end('<!doctype html><title>Form</title><input aria-label="Name">');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const open = (timeout?: number) => launch(web({ app: { url } }), { cwd: mkdtempSync(path.join(tmpdir(), 'e2e-web-launch-')), ...(timeout === undefined ? {} : { timeout }) });

  it('opens the caller-provided service URL in direct and prepared contexts', async () => {
    const engine = web({ app: { service: 'frontend' } });
    const services = { frontend: { url: `${url}/shop/` } };
    await using direct = await launch(engine, { services });
    await direct.app.open();
    expect(await direct.screen.url()).toBe(services.frontend.url);
    await using prepared = prepare(engine, { services });
    await using shared = await launch(prepared);
    await shared.app.open();
    expect(await shared.screen.title()).toBe('Form');
  });

  it('redacts the Basic password and both token spellings without making them fillable', async () => {
    const basicAuth = { username: 'ada', password: 'preview-key-1' };
    const encoded = Buffer.from(`${basicAuth.username}:${basicAuth.password}`).toString('base64');
    expect(encoded).toMatch(/=$/);
    const echo = [basicAuth.password, encoded, encoded.replace(/=+$/, '')].join(' ');
    const masked = Array(3).fill('<secret:basicAuth.password>').join(' ');
    const logs: string[] = [];
    const errors: string[] = [];
    await using context = await launch(web({ app: { url, basicAuth } }), {
      onEvent: (event) => {
        if (event.type === 'console') logs.push(event.text);
        if (event.type === 'pageError') errors.push(event.error?.message ?? event.text);
      },
    });
    await context.app.open();
    await context.screen.evaluate((text) => {
      console.log(text);
      setTimeout(() => { throw new Error(text); }, 0);
      return null;
    }, echo);
    await expect.poll(() => logs).toContain(masked);
    await expect.poll(() => errors).toContain(masked);
    await expect(context.screen.getByRole('textbox', { name: 'Name' }).fill(secrets.get('basicAuth.password'))).rejects.toMatchObject({
      code: 'SECRET_UNAVAILABLE',
    });
  });

  it('lets tests and agents read a local page a link opened outside the app directory', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-file-site-'));
    try {
      const index = path.join(root, 'site', 'index.html');
      mkdirSync(path.dirname(index));
      writeFileSync(index, '<a href="../outside.html">Open file</a>');
      writeFileSync(path.join(root, 'outside.html'), '<h1>Private file</h1>');
      const engine = web({ app: { url: pathToFileURL(index).href } });
      let seen = '';
      await using context = await launch(engine, {
        agents: { default: { executor: { name: 'reader', runStep: async (step) => {
          seen = (await step.observe()).text;
          return { status: 'passed', summary: 'read' };
        } } } },
      });
      await context.app.open();
      expect(context.app.baseUrl).toBe(pathToFileURL(index).href);
      await context.screen.getByRole('link', { name: 'Open file' }).tap();
      await expect.poll(() => context.screen.tree()).toContain('Private file');
      await context.agent.act('Read this screen');
      expect(seen).toContain('Private file');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('shares a browser while keeping viewport, locale and time zone local to each launch', async () => {
    const defaults = { locale: 'en-US', timezoneId: 'UTC', viewport: { width: 1024, height: 768 } };
    const options = { locale: 'pl-PL', timezoneId: 'Europe/Warsaw', viewport: { width: 390, height: 844 } };
    const engine = web({ ...defaults, app: { url } });
    await using prepared = prepare(engine);
    using acquire = vi.spyOn(ChromiumWorker.prototype, 'acquireBrowser');
    await using alice = await launch(prepared, { name: 'alice', overrides: options });
    const browser = await acquire.mock.results.at(-1)!.value;
    await expect(launch(prepared, { overrides: { locale: '!!' } })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: expect.stringContaining('web launch overrides'),
    });
    await using bob = await launch(prepared, { name: 'bob' });
    expect(await acquire.mock.results.at(-1)!.value).toBe(browser);
    await Promise.all([alice.app.open(), bob.app.open()]);
    const profile = () => ({
      viewport: { width: innerWidth, height: innerHeight },
      locale: navigator.language,
      timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    expect(await alice.screen.evaluate(profile)).toEqual(options);
    expect(() => surfaceOf(engine)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('surfaceOf(context)') }));
    expect(surfaceOf({ ...engine, name: 'mobile' })).toBeUndefined();
    expect(surfaceOf(prepared)).toBeUndefined();
    expect(surfaceOf(alice)!.contextId()).not.toBe(surfaceOf(bob)!.contextId());
    await alice.dispose();
    expect(await bob.screen.evaluate(profile)).toEqual(defaults);
  });

  it('exposes the live CDP page, browser, and ids until the client closes', async () => {
    await using client = await launch(web({ app: { url } }));
    const live = surfaceOf(client)!;
    const invalidState = expect.objectContaining({ code: 'INVALID_STATE' });
    expect(() => live.page()).toThrow(invalidState);
    expect(() => live.targetId()).toThrow(invalidState);

    await client.app.open();

    const { result } = await live.page().send<{ result: { value: unknown } }>('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
    expect(result.value).toBe('Form');
    expect((await live.browser().send<{ product: string }>('Browser.getVersion')).product).toContain(client.metadata.version);
    const { targetInfo } = await live.browser().send('Target.getTargetInfo', { targetId: live.targetId() });
    expect(targetInfo).toMatchObject({ type: 'page', title: 'Form', browserContextId: live.contextId() });

    await client.dispose();
    for (const read of [live.page, live.browser, live.contextId, live.targetId]) expect(read).toThrow(invalidState);
  });

  it('ends a held browser session with its own client while another client shares the browser', async () => {
    await using prepared = prepare(web({ app: { url } }));
    await using alice = await launch(prepared, { name: 'alice' });
    await using bob = await launch(prepared, { name: 'bob' });
    await Promise.all([alice.app.open(), bob.app.open()]);
    const held = surfaceOf(alice)!.browser();
    const watching = surfaceOf(bob)!.browser();
    const seen = vi.fn();
    held.on('Target.targetCreated', seen);
    const pending = held.once('Target.targetCreated', () => false);
    const invalidState = expect.objectContaining({ code: 'INVALID_STATE' });
    const ended = expect(pending).rejects.toEqual(invalidState);

    await held.send('Target.setDiscoverTargets', { discover: true });
    expect(seen).toHaveBeenCalled();
    await alice.dispose();
    await ended;
    seen.mockClear();
    await expect(held.send('Browser.getVersion')).rejects.toEqual(invalidState);
    await expect(held.once('Target.targetCreated')).rejects.toEqual(invalidState);
    expect(() => held.on('Target.targetCreated', seen)).toThrow(invalidState);

    const created = watching.once<{ targetInfo: { browserContextId?: string } }>('Target.targetCreated', ({ targetInfo }) => targetInfo.browserContextId === surfaceOf(bob)!.contextId());
    await bob.newScreen();
    await created;
    expect(seen).not.toHaveBeenCalled();
  });

  it('delivers page events to surfaceOf(context).page() until the listener is removed', async () => {
    await using client = await launch(web({ app: { url } }));
    await client.app.open();
    const page = surfaceOf(client)!.page();
    const seen: string[] = [];
    const stop = page.on('Page.navigatedWithinDocument', ({ url: shown }) => seen.push(new URL(String(shown)).hash));
    const first = page.once('Page.navigatedWithinDocument');
    await client.screen.evaluate("void (location.hash = 'first')");
    await first;
    stop();
    const second = page.once('Page.navigatedWithinDocument');
    await client.screen.evaluate("void (location.hash = 'second')");
    await second;
    expect(seen).toEqual(['#first']);
  });

  it('fails the next step and dispose() on an error a surfaceOf(context) listener throws, sync or async', async () => {
    const errors: unknown[] = [];
    const client = await launch(web({ app: { url } }), { onEvent: (event) => { if (event.type === 'error') errors.push(event.error); } });
    try {
      await client.app.open();
      const page = surfaceOf(client)!.page();
      page.on('Runtime.consoleAPICalled', () => { throw new Error('boom'); });
      page.on('Runtime.consoleAPICalled', async () => { throw new Error('late boom'); });
      await page.send('Runtime.evaluate', { expression: "console.log('hello')" });
      await vi.waitFor(() => expect(errors).toEqual(['boom', 'late boom'].map((text) => (
        expect.objectContaining({ code: 'ENGINE_FAILURE', message: `Runtime.consoleAPICalled listener failed: ${text}` })
      ))));
      await expect(client.screen.title()).rejects.toThrow('Runtime.consoleAPICalled listener failed: boom');
    } finally {
      await expect(client.dispose()).rejects.toThrow('Runtime.consoleAPICalled listener failed: late boom');
    }
  });

  it('redacts configured secrets in override validation errors', async () => {
    const token = 'not_a_locale_12345';
    const client = launch(web({ app: { url } }), { secrets: { TOKEN: token }, overrides: { locale: token } });
    await expect(client).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.not.stringContaining(token) });
  });

  it.each([true, false])('closes only the dedicated browser with its client (dedicatedProcess default %s)', async (dedicatedProcess) => {
    await using prepared = prepare(web({ dedicatedProcess, app: { url } }));
    using acquire = vi.spyOn(ChromiumWorker.prototype, 'acquireBrowser');
    await using first = await launch(prepared);
    const firstBrowser = await acquire.mock.results.at(-1)!.value;
    await using second = await launch(prepared, { overrides: { dedicatedProcess: !dedicatedProcess } });
    const [privateClient, sharedClient] = dedicatedProcess ? [first, second] : [second, first];
    const secondBrowser = await acquire.mock.results.at(-1)!.value;
    const [browser, shared] = dedicatedProcess ? [firstBrowser, secondBrowser] : [secondBrowser, firstBrowser];
    expect(browser).not.toBe(shared);
    await privateClient.dispose();
    expect(browser.isConnected()).toBe(false);
    await sharedClient.dispose();
    expect(shared.isConnected()).toBe(true);
  });

  it('distinguishes a closed app from a closed popup when reading the title or URL', async () => {
    await using context = await open();
    await context.app.open();
    const popup = await context.newScreen();
    await context.app.close();
    await expect(popup.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    await expect(popup.url()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    await context.app.open();
    await expect(popup.title()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(popup.url()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('reports navigations without a document as test failures', async () => {
    await using context = await launch(web({ app: { url } }));
    await context.app.open();
    await expect(context.screen.navigate('/empty')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(context.screen.navigate('/empty?token=PRIVATE')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'navigation to /empty failed: net::ERR_ABORTED' });
    await expect(context.screen.navigate('/download')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('taps from the border inset of SVG embedded HTML', async () => {
    await using context = await launch(web({ app: { url } }));
    await context.app.open();
    for (const [caseZoom, caseViewBox, caseScale] of [[1, '0 0 200 100', 2], [2, '0 0 200 100', 1], [2, '0 0 400 200', 3]] as const) {
      await context.screen.evaluate(({ zoom, viewBox, scale }) => {
        document.body.style.margin = '80px';
        document.body.innerHTML = `
          <div style="zoom:${zoom}">
            <svg width="200" height="100" viewBox="${viewBox}">
              <g transform="scale(${scale})">
                <foreignObject width="100" height="60">
                  <div id="target" style="border:5px solid;width:30px;height:20px">
                    <button id="inside" style="display:block;width:30px;height:20px;border:0;padding:0">OK</button>
                  </div>
                </foreignObject>
              </g>
            </svg>
          </div>`;
        document.body.dataset.clicked = '';
        document.getElementById('inside')!.addEventListener('click', () => { document.body.dataset.clicked = 'inside'; });
        return null;
      }, { zoom: caseZoom, viewBox: caseViewBox, scale: caseScale });
      await context.screen.locator('#target').tap({ position: { x: 2, y: 2 } });
      expect(await context.screen.evaluate(() => document.body.dataset.clicked ?? ''), `zoom ${caseZoom}, viewBox ${caseViewBox}, scale ${caseScale}`).toBe('inside');
    }
  });

  it('retries the app URL after a failed first navigation and respects an explicit blank page', async () => {
    const context = await open();
    try {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await expect(context.app.open()).rejects.toMatchObject({ code: 'APP_UNREACHABLE' });
      await expect(context.screen.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      expect(await context.screens()).toHaveLength(0);
      await new Promise<void>((resolve) => server.listen(Number(new URL(url).port), '127.0.0.1', resolve));
      await context.app.open();
      expect(await context.screen.url()).toBe(`${url}/`);
      await context.app.close();
      await context.screen.navigate('about:blank');
      await context.app.open();
      expect(await context.screen.url()).toBe('about:blank');
    } finally {
      await context.dispose();
    }
  });

  it('opens and navigates past a stalled image and hides unrecognized key text', async () => {
    await using context = await launch(web({ app: { url: `${url}/stalled` } }));
    await context.app.open({ timeout: 5_000 });
    expect(await context.screen.title()).toBe('Ready');
    await context.screen.navigate('/stalled', { timeout: 5_000 });
    expect(await context.screen.title()).toBe('Ready');
    const failure = context.screen.keyboard.press('Hunter22');
    await expect(failure).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.not.stringContaining('Hunter22') });
    await expect(failure).rejects.not.toHaveProperty('cause');
  });

  it('keeps the page of a first screen.navigate() whose load wait timed out after the document committed', async () => {
    await using context = await open();
    await expect(context.screen.navigate('/stalled', { waitUntil: 'load', timeout: 2_000 })).rejects.toMatchObject({ category: 'test' });
    expect(await context.screen.title()).toBe('Ready');
    expect(await context.screen.url()).toBe(`${url}/stalled`);
  });

  it('keeps the original screen extension pointed at the new first tab after restart', async () => {
    await using context = await open();
    const { screen } = context;
    await screen.navigate('/before');
    const [original] = await context.screens();
    expect(await screen.url()).toBe(`${url}/before`);
    await context.app.open({ restart: true });
    expect(await original!.isClosed()).toBe(true);
    expect(await screen.isClosed()).toBe(false);
    expect(await screen.url()).toBe(`${url}/`);
    expect(await screen.evaluate(() => location.pathname)).toBe('/');
  });

  it('waits for the requested load event and leaves the first screen on its own tab', async () => {
    await using context = await open();
    const { screen } = context;
    await screen.navigate('/stalled', { waitUntil: 'domcontentloaded' });
    await expect(screen.navigate('/stalled', { waitUntil: 'load', timeout: 500 })).rejects.toMatchObject({ category: 'test' });
    await screen.navigate('/', { waitUntil: 'networkidle' });
    const popup = await context.waitForScreen(async () => { await screen.evaluate(() => { window.open('/popup'); return null; }); });
    expect(await popup.isActive()).toBe(false);
    await popup.activate();
    expect(await popup.isActive()).toBe(true);
    expect(await screen.url()).toBe(`${url}/`);
    await popup.close();
    expect(await screen.isActive()).toBe(true);
    await expect(context.waitForScreen(async () => {}, { timeout: 100 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails screen.navigate() and the history steps at the launch timeout, not before', async () => {
    const context = await open(TIMEOUT_MS);
    try {
      const started = Date.now();
      await expect(context.screen.navigate('/hangs#PRIVATE')).rejects.toMatchObject({ category: 'test', message: 'navigation to /hangs failed: operation timed out' });
      expect(Date.now() - started).toBeGreaterThanOrEqual(AT_TIMEOUT_MS);
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS + 2_000);
      await expect(context.screen.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      expect(await context.screens()).toHaveLength(0);

      await context.screen.navigate('/other', { waitUntil: 'load' });
      await expect(context.screen.navigate('/other', { waitUntil: 'invalid' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await context.screen.navigate('/hangs-on-reload', { waitUntil: 'load' });
      const reloading = Date.now();
      await expect(context.screen.reload()).rejects.toBeInstanceOf(Error);
      expect(Date.now() - reloading).toBeGreaterThanOrEqual(AT_TIMEOUT_MS);
      expect(Date.now() - reloading).toBeLessThan(TIMEOUT_MS + 2_000);
    } finally {
      await context.dispose();
    }
  });

  it('fails screen.waitForURL() with no timeout of its own at the launch timeout, not before', async () => {
    await using context = await open(TIMEOUT_MS);
    await context.screen.navigate('/');

    const started = Date.now();
    await expect(context.screen.waitForURL(/\/never$/)).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(AT_TIMEOUT_MS);
    expect(elapsed).toBeLessThan(TIMEOUT_MS + 2_000);
  });

  it('matches in screen.waitForURL() a URL the tab shows for less than one read', async () => {
    await using context = await open();
    await context.screen.navigate('/');
    await Promise.all([
      context.screen.waitForURL(/\?step=review$/, { timeout: 5_000 }),
      context.screen.evaluate(() => {
        history.pushState({}, '', '?step=review');
        history.replaceState({}, '', '?step=pay');
        return null;
      }),
    ]);
    expect(await context.screen.url()).toBe(`${url}/?step=pay`);
  });

  it('reaches the field the app swaps in as it takes focus, for focus(), press() and fill(), and fills the editor part it rebuilds', async () => {
    await using context = await open();
    const formula = context.screen.getByRole('textbox', { name: 'Formula bar' });
    const focusedSelection = () => context.screen.evaluate(() => {
      const input = document.querySelector('input')!;
      return [document.activeElement === input, input.selectionStart, input.selectionEnd];
    });
    await context.screen.navigate('/lazy-editor');
    await formula.focus();
    expect(await focusedSelection()).toEqual([true, 0, 0]);
    await context.screen.navigate('/lazy-editor');
    await formula.press('ControlOrMeta+a');
    expect(await focusedSelection()).toEqual([true, 0, 5]);
    await context.screen.navigate('/lazy-editor');
    await formula.fill('Sum');
    expect(await context.screen.evaluate(() => document.querySelector('input')!.value)).toBe('Sum');
    await context.screen.navigate('/lazy-editor?microtask');
    await formula.fill('Sum');
    expect(await context.screen.evaluate(() => document.querySelector('input')!.value)).toBe('Sum');
    await context.screen.navigate('/lazy-editor?date');
    await context.screen.getByLabel('Formula bar').fill('2027-04-14');
    expect(await context.screen.evaluate(() => document.querySelector('input')!.value)).toBe('2027-04-14');
    await context.screen.navigate('/placeholder-field');
    await context.screen.locator('#temp').fill('Coffee');
    expect(await context.screen.locator('#sku').inputValue()).toBe('Coffee');
    for (const rebuilt of ['/rebuilt-editor', '/rebuilt-editor?microtask']) {
      await context.screen.navigate(rebuilt);
      await context.screen.locator('b').fill('Typed');
      expect(await context.screen.evaluate(() => document.querySelector('[contenteditable]')!.textContent), rebuilt).toBe('Before Typed after');
    }
  });

  it('acts in the frame the page mounts again as focus moves into the old one, for fill() and press(), in and out of process', async () => {
    const chrome = await launchRemoteChrome(['--site-per-process']);
    try {
      const isolated = web({ connect: { cdpEndpoint: () => chrome.endpoint }, app: { url } });
      for (const checkout of ['/checkout', '/checkout?cross-site']) {
        await using context = checkout === '/checkout' ? await open() : await launch(isolated, { cwd: mkdtempSync(path.join(tmpdir(), 'e2e-web-launch-')) });
        const frame = context.screen.frameLocator('iframe');
        const card = frame.getByLabel('Card number');
        const remountOnFocus = async () => {
          await context.screen.navigate(checkout, { waitUntil: 'load' });
          await context.screen.getByLabel('Tip').fill('5');
        };
        await remountOnFocus();
        await card.fill('4242');
        expect(await card.inputValue(), checkout).toBe('4242');
        await remountOnFocus();
        await card.press('4');
        expect(await card.inputValue(), checkout).toBe('4');
      }
    } finally {
      await closeRemoteChrome(chrome);
    }
  });

  it('sends focus() and press() input to the field the focus handler hands focus to, even when it replaces the target', async () => {
    await using context = await open();
    const proxy = context.screen.getByRole('textbox', { name: 'Search cards' });
    const query = context.screen.getByRole('textbox', { name: 'Search query' });
    await context.screen.navigate('/search-popover');
    await proxy.focus();
    await context.screen.keyboard.type('design');
    expect(await query.inputValue()).toBe('design');
    await context.screen.navigate('/search-popover');
    await proxy.press('d');
    expect(await query.inputValue()).toBe('d');
    await context.screen.navigate('/grid-editor');
    await context.screen.locator('#price').press('5');
    expect(await context.screen.locator('input').inputValue()).toBe('5');
  });

  it('focuses a focusable MathML formula for focus() and press()', async () => {
    await using context = await open();
    const formula = context.screen.locator('math');
    await context.screen.navigate('/equation');
    await formula.focus();
    expect(await context.screen.evaluate(() => document.activeElement === document.querySelector('math'))).toBe(true);
    await context.screen.navigate('/equation');
    await formula.press('Enter');
    expect(await context.screen.getByRole('textbox', { name: 'Formula input' }).isVisible()).toBe(true);
  });

  it('presses named keys and a character off the US layout on screen.keyboard', async () => {
    const context = await open();
    try {
      await context.screen.navigate('/');
      await context.screen.getByRole('textbox', { name: 'Name' }).tap();
      await context.screen.keyboard.press('ł');
      await context.screen.keyboard.press('Digit5');
      await context.screen.keyboard.press('Shift+KeyA');
      expect(await context.screen.evaluate(() => document.querySelector('input')!.value)).toBe('ł5A');
    } finally {
      await context.dispose();
    }
  });

  it('gives focus back to the target before press() when its first focus mounts an editor inside it', async () => {
    await using context = await open();
    await context.screen.navigate('/cell-editor');
    await context.screen.locator('#price').press('ArrowRight');
    expect(await context.screen.evaluate(() => document.activeElement!.id)).toBe('qty');
  });
});
