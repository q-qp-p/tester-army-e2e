import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launch, type SessionEvent } from '@e2e-dev/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { surfaceOf, web } from '../../src/engine.ts';
import { installedExecutable } from '../../src/install.ts';
import { decodePng } from '../helpers/png.ts';
import { SELF_SIGNED } from '../helpers/tls.ts';

const PAGE = `<!doctype html><title>Orders</title>
<style>body { margin: 0; background: rgb(0, 128, 0) }</style>
<h1>Orders</h1>
<label>Name <input id="name"></label>
<button onclick="greeting.textContent = 'Hello ' + document.getElementById('name').value">Greet</button>
<button onclick="fetch('/api/total').then((r) => r.json()).then(({ total }) => { sum.textContent = 'Total ' + total; })">Load total</button>
<a href="/report" download>Export</a>
<label>Folder <input id="folder" type="file" webkitdirectory></label>
<button onclick="document.getElementById('folder').click()">Pick folder</button>
<p id="greeting"></p><p id="sum"></p>`;

const IDB_PAGE = `<!doctype html><title>IndexedDB</title><script>
window.idb = (mode, act) => new Promise((resolve, reject) => {
  const open = indexedDB.open('types', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('items');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const transaction = open.result.transaction('items', mode);
    const requests = act(transaction.objectStore('items'));
    transaction.oncomplete = () => { open.result.close(); resolve(requests?.map((request) => request.result)); };
    transaction.onabort = () => reject(transaction.error);
  };
});
</script>`;

const POPUP = `<!doctype html><div id="host"></div><script>host.attachShadow({ mode: 'closed' }).innerHTML = '<button>Popup pay</button>'</script><p id="ready"></p>`;

const PENDING = `<!doctype html><style>
@font-face { font-family: Missing; src: url(/missing-font) }
@font-face { font-family: Late; src: url(/late-font) }
h1 { font-family: Missing, Late }
</style><h1>Pending</h1><img src="/never">`;

declare function idb(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest[] | void): Promise<unknown[] | undefined>;

const PINNED = createRequire(import.meta.url)('../../browsers.json') as Readonly<Record<'firefox' | 'webkit', Readonly<Record<string, object>>>>;

const REQUIRED = process.env['E2E_REQUIRE_E2E_BROWSERS'] ?? '';

const INSTALLED = {
  firefox: await installedExecutable('firefox', process.env, false) !== false,
  webkit: await installedExecutable('webkit', process.env, false) !== false,
} as const;

describe.each(['firefox', 'webkit'] as const)('web({ browser: %j })', (browser) => {
  const ready = INSTALLED[browser];
  let server: Server;
  let url = '';
  const gated: string[] = [];
  let markHidden = (): void => undefined;
  const hidden = new Promise<void>((resolve) => {
    markHidden = resolve;
  });

  beforeAll(async () => {
    if (!ready) return;
    server = createServer((request, response) => {
      if (request.url === '/api/total') return void response.writeHead(200, { 'content-type': 'application/json' }).end('{"total":1}');
      if (request.url === '/report') return void response.writeHead(200, { 'content-disposition': 'attachment; filename="report.csv"' }).end('a,b');
      if (request.url === '/teapot') return void response.writeHead(418).end();
      if (request.url === '/agent') return void response.end(request.headers['user-agent']);
      if (request.url === '/gate' || request.url?.startsWith('/leave')) {
        const { host, authorization, 'x-gate': gate, 'user-agent': agent, 'accept-language': language } = request.headers;
        if (host?.startsWith('localhost')) gated.push([request.method, gate, authorization, agent === 'gatekeeper' || agent?.startsWith('com.apple.WebKit.') || language === 'gate'].join(' '));
        response.setHeader('access-control-allow-origin', '*').setHeader('access-control-allow-headers', 'x-add');
        if (request.method === 'OPTIONS') return void response.writeHead(204).end();
      }
      if (request.url === '/gate') return void response.end(String(request.headers['x-gate']));
      if (request.url?.startsWith('/leave')) return void response.writeHead(302, { location: request.url.slice('/leave?'.length) }).end();
      if (request.url === '/echo') return void response.end(request.headers.cookie ?? '');
      if (request.url === '/idb') return void response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(IDB_PAGE);
      if (request.url === '/popup') return void response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(POPUP);
      if (request.url === '/pending') return void response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PENDING);
      if (request.url === '/never') return;
      if (request.url === '/hiding') return void response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><h1>Leaving</h1><script>addEventListener('pagehide', () => { navigator.sendBeacon('/hidden'); const end = Date.now() + 2000; while (Date.now() < end); });</script>`);
      if (request.url === '/hidden') {
        markHidden();
        return void response.end();
      }
      if (request.url === '/moved') return void response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><h1>Moved</h1>');
      if (request.url === '/missing-font') {
        const timer = setTimeout(() => response.writeHead(404).end(), 500);
        return void request.on('close', () => clearTimeout(timer));
      }
      if (request.url === '/late-font') {
        const timer = setTimeout(() => response.writeHead(200, { 'content-type': 'font/ttf' }).end(), 1_000);
        return void request.on('close', () => clearTimeout(timer));
      }
      if (request.url === '/sw.js') return void response.writeHead(200, { 'content-type': 'text/javascript' }).end("addEventListener('activate', (event) => event.waitUntil(clients.claim()));");
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    if (!ready) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it.runIf(REQUIRED === '1' ? `${process.platform}-${process.arch}` in PINNED[browser] : REQUIRED.split(',').includes(browser))('has its pinned build installed where the run requires it', () => {
    expect(ready, `run "npx @e2e-dev/web install ${browser}"`).toBe(true);
  });

  it.skipIf(!ready)('drives the page, its cookies, network, downloads, and raw CDP on the pinned build', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    expect(client.metadata.browser).toBe(browser);
    expect(client.metadata.version).toMatch(/^\d+\.\d+/);

    await screen.navigate('/');
    expect(JSON.stringify(await screen.tree())).toContain('Load total');
    await screen.getByRole('textbox', { name: 'Name' }).fill('Ada');
    await screen.getByRole('button', { name: 'Greet' }).click();
    await expect.poll(() => screen.evaluate(() => document.getElementById('greeting')!.textContent)).toBe('Hello Ada');

    await client.route('**/api/total', (route) => route.fulfill({ json: { total: 42 } }));
    await screen.getByRole('button', { name: 'Load total' }).tap();
    await expect.poll(() => screen.evaluate(() => document.getElementById('sum')!.textContent)).toBe('Total 42');

    await client.setCookies([{ name: 'session', value: 'ada', url: '/' }]);
    expect(await client.cookies()).toEqual([expect.objectContaining({ name: 'session', value: 'ada' })]);
    expect(await screen.evaluate(() => fetch('/echo').then((response) => response.text()))).toBe('session=ada');

    const image = decodePng(await readFile(await screen.screenshot()));
    expect(image).toMatchObject({ width: 1280, height: 720 });
    expect(image.pixelAt(1_200, 700)).toEqual([0, 128, 0, 255]);

    const download = await client.waitForDownload(() => screen.getByRole('link', { name: 'Export' }).click());
    expect(download.suggestedFilename).toBe('report.csv');
    expect(await readFile(download.path, 'utf8')).toBe('a,b');

    const live = surfaceOf(client)!;
    const { result } = await live.page().send<{ result: { value: unknown } }>('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
    expect(result.value).toBe('Orders');
    expect((await live.browser().send<{ product: string }>('Browser.getVersion')).product).toContain(client.metadata.version);
    const { targetInfo } = await live.browser().send('Target.getTargetInfo', { targetId: live.targetId() });
    expect(targetInfo).toMatchObject({ type: 'page', targetId: live.targetId(), browserContextId: live.contextId() });

    await screen.evaluate(`() => {
      document.body.innerHTML = '<select multiple><option>Open</option><optgroup hidden><option>Closed</option></optgroup></select>';
      const host = document.body.appendChild(document.createElement('div'));
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = '<button>Inside</button><div contenteditable role="textbox" aria-label="Notes">old</div>';
      window.notes = root.lastChild;
      window.Map = 1;
    }`);
    expect(await screen.getByRole('button', { name: 'Inside' }).count()).toBe(1);
    const notes = screen.getByRole('textbox', { name: 'Notes' });
    const readNotes = () => screen.evaluate(() => (window as unknown as { notes: Node }).notes.textContent);
    await notes.fill('new text');
    expect(await readNotes()).toBe('new text');
    await notes.clear();
    expect(await readNotes()).toBe('');
    const options = screen.locator('option');
    expect(await options.count()).toBe(2);
    expect(await options.first().isVisible()).toBe(true);
    expect(await options.last().isHidden()).toBe(true);

    await screen.evaluate(() => {
      document.open();
      document.write('<div id="host"></div><button onclick="window.open(\'/popup\')">Open popup</button>');
      document.close();
      document.getElementById('host')!.attachShadow({ mode: 'closed' }).innerHTML = '<button>Rewritten</button>';
      return null;
    });
    expect(await screen.getByRole('button', { name: 'Rewritten' }).count()).toBe(1);

    const popup = await client.waitForScreen(() => screen.getByRole('button', { name: 'Open popup' }).tap());
    await expect.poll(() => popup.locator('#ready').count()).toBe(1);
    expect(await popup.getByRole('button', { name: 'Popup pay' }).count()).toBe(1);
  }, 60_000);

  it.skipIf(!ready)('presses editing keys that change nothing and the same keys where they edit', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    await screen.navigate('/');
    const field = screen.getByRole('textbox', { name: 'Name' });
    const state = () => screen.evaluate(() => {
      const { value, selectionStart, selectionEnd } = document.querySelector<HTMLInputElement>('#name')!;
      return [value, selectionStart, selectionEnd];
    });
    const press = async (...keys: readonly string[]) => {
      for (const key of keys) await field.press(key);
      return state();
    };

    expect(await press('ArrowLeft', 'Backspace', 'Delete')).toEqual(['', 0, 0]);
    await field.fill('abc');
    expect(await press('ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'Backspace')).toEqual(['abc', 0, 0]);
    expect(await press('Delete', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'Delete')).toEqual(['bc', 2, 2]);
    expect(await press('Backspace', 'Shift+ArrowLeft')).toEqual(['b', 0, 1]);
  }, 60_000);

  it.skipIf(!ready)('types into the body of a designMode frame, not into the field that had focus before', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    await screen.navigate('/');
    await screen.evaluate(() => {
      const frame = document.body.appendChild(document.createElement('iframe'));
      frame.contentDocument!.designMode = 'on';
      return null;
    });
    await screen.getByRole('textbox', { name: 'Name' }).fill('Ada');
    const body = screen.frameLocator('iframe').locator('body');
    const state = () => screen.evaluate(() => [document.querySelector<HTMLInputElement>('#name')!.value, document.querySelector('iframe')!.contentDocument!.body.textContent]);
    await body.fill('Hello');
    expect(await state()).toEqual(['Ada', 'Hello']);
    await body.clear();
    expect(await state()).toEqual(['Ada', '']);
    await screen.getByRole('textbox', { name: 'Name' }).focus();
    await body.pressSequentially('Hi');
    expect(await state()).toEqual(['Ada', 'Hi']);
  }, 60_000);

  it.skipIf(!ready)('taps buttons inside a CSS-zoomed iframe and a frame nested in it, and refuses them where an overlay in the zoomed frame covers them', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    await screen.navigate('/');
    const press = (name: string) => `onclick="top.document.title = '${name}'"`;
    const nested = `<body style="margin:0"><button style="position:absolute;left:20px;top:20px;width:80px;height:30px" ${press('Inner')}>Inner</button>`;
    await screen.evaluate((html) => {
      const frame = document.body.appendChild(document.createElement('iframe'));
      frame.style.cssText = 'zoom:1.5;width:400px;height:300px;border:0';
      frame.srcdoc = html;
      return null;
    }, `<body style="margin:0"><button style="position:absolute;left:5px;top:5px;width:80px;height:30px" ${press('Go')}>Go</button>`
      + `<div class="cover" hidden style="position:absolute;left:35px;top:5px;width:20px;height:30px" ${press('covered')}></div>`
      + `<iframe srcdoc="${nested.replaceAll('"', '&quot;')}" style="position:absolute;left:60px;top:120px;width:200px;height:100px;border:0"></iframe>`
      + `<div class="cover" hidden style="position:absolute;left:100px;top:140px;width:40px;height:30px" ${press('covered')}></div>`);
    const zoomed = screen.frameLocator('iframe');
    const buttons = [['Go', zoomed.getByRole('button', { name: 'Go' })], ['Inner', zoomed.frameLocator('iframe').getByRole('button', { name: 'Inner' })]] as const;
    for (const [name, button] of buttons) {
      await button.tap();
      expect(await screen.evaluate(() => document.title)).toBe(name);
    }
    await screen.evaluate(() => {
      document.title = '';
      for (const cover of document.querySelector('iframe')!.contentDocument!.querySelectorAll<HTMLElement>('.cover')) cover.hidden = false;
      return null;
    });
    for (const [, button] of buttons) await expect(button.tap({ timeout: 2_000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(await screen.evaluate(() => document.title)).toBe('');
  }, 60_000);

  it.skipIf(!ready)('uploads a folder with relative paths, through the input and its chooser', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'e2e-folder-'));
    try {
      const folder = path.join(root, 'site');
      await mkdir(path.join(folder, 'assets'), { recursive: true });
      await writeFile(path.join(folder, 'index.html'), 'home');
      await writeFile(path.join(folder, 'assets', 'logo.bin'), new Uint8Array([0, 128, 255]));
      await using client = await launch(web({ browser, app: { url } }));
      const { screen } = client;
      for (const control of [screen.getByLabel('Folder'), screen.getByRole('button', { name: 'Pick folder' })]) {
        await screen.navigate('/');
        await screen.evaluate(() => {
          const input = document.querySelector<HTMLInputElement>('#folder')!;
          const from = Array.from;
          Array.from = new Proxy(from, {
            apply(target, receiver, args) {
              if (args[0] instanceof FileList) throw new Error('Unexpected FileList');
              return Reflect.apply(target, receiver, args);
            },
          });
          input.addEventListener('input', () => { document.title = 'input'; });
          input.addEventListener('change', () => {
            Array.from = from;
            document.title += ' ' + Array.from(input.files!, (file) => file.webkitRelativePath).join(' ');
          });
          return null;
        });
        await control.setInputFiles(folder);
        await screen.evaluate(() => Array.from({ length: 300 }, () => Array.from({ length: 20_000 }, (_, index) => ({ index })).length).length);
        expect(await screen.evaluate(() => Promise.all(Array.from(document.querySelector<HTMLInputElement>('#folder')!.files!, async (file) => (
          [file.webkitRelativePath, [...new Uint8Array(await file.arrayBuffer())]]
        ))))).toEqual([['site/assets/logo.bin', [0, 128, 255]], ['site/index.html', [104, 111, 109, 101]]]);
        expect(await screen.title()).toBe('input site/assets/logo.bin site/index.html');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(!ready)('uploads a symlinked file under the name of the link', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'e2e-link-'));
    try {
      await writeFile(path.join(root, 'data.json'), '{}');
      await symlink('data.json', path.join(root, 'link.json'));
      await using client = await launch(web({ browser, app: { url } }));
      const { screen } = client;
      await screen.navigate('/');
      await screen.evaluate(() => {
        document.body.insertAdjacentHTML('beforeend', '<label>Data <input id="data" type="file"></label>');
        return null;
      });
      await screen.getByLabel('Data').setInputFiles(path.join(root, 'link.json'));
      expect(await screen.evaluate(() => Promise.all(Array.from(document.querySelector<HTMLInputElement>('#data')!.files!, async (file) => (
        [file.name, await file.text()]
      ))))).toEqual([['link.json', '{}']]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(!ready)('sends app.headers on the redirect hops that land on the app origin, and no other', async () => {
    const elsewhere = url.replace('127.0.0.1', 'localhost');
    await using client = await launch(web({ browser, app: { url, headers: { 'X-Gate': 'open' } } }));
    const { screen } = client;
    const sent = async (target: string) => {
      await screen.navigate(target);
      return screen.evaluate(() => document.body.textContent);
    };
    expect(await sent(`${url}/leave?${url}/gate`)).toBe('open');
    expect(await sent(`${url}/leave?${elsewhere}/gate`)).toBe('undefined');
    expect(await sent(`${elsewhere}/leave?${url}/gate`)).toBe('open');
    expect(await sent(`${url}/leave?${elsewhere}/leave?${url}/leave?${elsewhere}/gate`)).toBe('undefined');
  }, 60_000);

  it.skipIf(!ready)('keeps configured and route credentials off every request a fetch redirects to another origin', async () => {
    const elsewhere = url.replace('127.0.0.1', 'localhost');
    const headers = { 'X-Gate': 'open', 'User-Agent': 'gatekeeper', 'Accept-Language': 'gate', Authorization: 'Basic gate' };
    await using client = await launch(web({ browser, app: { url, headers } }));
    const { screen } = client;
    await screen.navigate('/');
    const sent = async (target: string, added: Record<string, string> = {}) => {
      gated.length = 0;
      await screen.evaluate(([to, init]) => fetch(to, { headers: init }).then((response) => response.text()), [target, added] as const);
      return [...gated];
    };
    const seen = client.waitForRequest((request) => request.url === `${elsewhere}/gate`);
    expect(await sent(`${url}/leave?${elsewhere}/leave?${elsewhere}/gate`)).toEqual(['GET   false', 'GET   false']);
    expect((await seen).headers['x-gate']).toBeUndefined();
    expect(await sent(`${url}/leave?${elsewhere}/gate`, { 'x-add': '1' })).toEqual(['OPTIONS   false', 'GET   false']);
    await client.route('**/leave?**', (route) => route.continue({ headers: { ...route.request.headers, 'x-route': '1' } }));
    expect(await sent(`${url}/leave?${elsewhere}/leave?${elsewhere}/gate`)).toEqual(['GET   false', 'GET   false']);
  }, 60_000);

  it.skipIf(!ready)('logs a failed request as a network event, not as console output of the page', async () => {
    const events: SessionEvent[] = [];
    await using client = await launch(web({ browser, app: { url } }), { onEvent: (event) => events.push(event) });
    await client.screen.navigate('/');
    const page = surfaceOf(client)!.page();
    const reported = page.once<{ entry: { source: string } }>('Log.entryAdded', ({ entry }) => entry.source === 'network');
    await client.screen.evaluate(async () => {
      await fetch('/teapot');
      console.error('no coffee');
      setTimeout(() => { throw new RangeError('no cups'); }, 0);
      return null;
    });
    await reported;
    await expect.poll(() => events.map(({ type }) => type)).toEqual(expect.arrayContaining(['network', 'console', 'pageError']));
    expect(events.filter(({ type }) => type === 'network')).toEqual([expect.objectContaining({ status: 418, url: `${url}/teapot` })]);
    expect(events.filter(({ type }) => type === 'console')).toEqual([expect.objectContaining({ level: 'error', text: 'no coffee' })]);
  }, 60_000);

  it.skipIf(!ready)('returns from an evaluate that navigates the page', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    for (let round = 0; round < 10; round += 1) {
      await screen.navigate('/');
      await screen.evaluate('(target) => { window.location.href = target; }', `${url}/echo?${String(round)}`);
      await screen.waitForURL(`**/echo?${String(round)}`);
    }
  }, 60_000);

  it.skipIf(!ready)('reads the tree of the document a navigation commits while the old one unloads', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    await screen.navigate('/hiding');
    await screen.evaluate('() => { window.location.href = "/moved"; }');
    await hidden;
    expect(JSON.stringify(await screen.tree())).toContain('Moved');
  }, 60_000);

  it.skipIf(!ready || process.platform === 'win32')('opens the page when TMPDIR is a relative path', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'e2e-relative-tmp-'));
    vi.stubEnv('TMPDIR', path.relative(process.cwd(), directory));
    try {
      await using client = await launch(web({ browser, app: { url } }));
      await client.screen.navigate('/');
      expect(JSON.stringify(await client.screen.tree())).toContain('Orders');
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(!ready)('says why an app did not open: nothing listens there, or its certificate is not trusted', async () => {
    const secure = createSecureServer(SELF_SIGNED);
    const closed = createServer();
    await Promise.all([secure, closed].map((each) => new Promise<void>((resolve) => each.listen(0, '127.0.0.1', resolve))));
    const [securePort, closedPort] = [secure, closed].map((each) => (each.address() as AddressInfo).port);
    await new Promise((resolve) => closed.close(resolve));
    try {
      await using down = await launch(web({ browser, app: { url: `http://127.0.0.1:${String(closedPort)}` } }));
      await expect(down.app.open()).rejects.toMatchObject({ name: 'InfrastructureError', code: 'APP_UNREACHABLE', message: expect.stringMatching(/ECONNREFUSED|ERR_CONNECTION_REFUSED/) });
      await using untrusted = await launch(web({ browser, app: { url: `https://127.0.0.1:${String(securePort)}` } }));
      await expect(untrusted.app.open()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/DEPTH_ZERO_SELF_SIGNED_CERT|net::ERR_CERT_AUTHORITY_INVALID/) });
    } finally {
      secure.closeAllConnections();
      await new Promise((resolve) => secure.close(resolve));
    }
  }, 60_000);

  it.skipIf(!ready)('takes a screenshot while an image never loads, once the fallback web font arrives', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    await screen.navigate('/pending');
    expect(await screen.evaluate(() => document.readyState)).toBe('interactive');
    await screen.screenshot();
    expect(await screen.evaluate(() => [...document.fonts].map((face) => face.status))).not.toContain('loading');
  }, 60_000);

  it.skipIf(!ready)('saves the storage of an origin with no open tab while a service worker controls the page', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    const other = url.replace('127.0.0.1', 'localhost');
    await screen.navigate(`${other}/`);
    await screen.evaluate(() => { localStorage.setItem('other', 'kept'); return null; });
    await screen.navigate('/');
    expect(await screen.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) await new Promise((resolve) => { navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }); });
      return navigator.serviceWorker.controller !== null;
    })).toBe(true);
    expect(await (await client.storage.get()).text()).toContain(other);
  }, 60_000);

  it.skipIf(!ready)('keeps IndexedDB dates, maps, sets, regexps, errors, buffers, blobs, and binary keys through a storage round trip', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    await screen.navigate('/idb');
    await screen.evaluate(async () => {
      const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
      const named = { constructor: 'c', toString: 't', valueOf: 1, hasOwnProperty: 'h' };
      const value = {
        when: new Date(1), map: new Map([[new Date(2), 'two']]), set: new Set(['a']), re: /a/gi, error: new RangeError('bad'),
        buffer, view: new Uint8Array(buffer, 1, 2), blob: new Blob(['hi'], { type: 'text/plain' }), file: new File(['f'], 'f.txt'),
        named, picked: new Set([named]),
      };
      await idb('readwrite', (store) => { store.put(value, new Date(5)); store.put([named, { named }], 'pair'); store.put('binary', new Uint8Array([9]).buffer); });
      return null;
    });
    const saved = await client.storage.get();
    await client.storage.clear();
    await client.storage.set(saved);
    await screen.navigate('/idb');
    const fields = [['constructor', 'c'], ['toString', 't'], ['valueOf', 1], ['hasOwnProperty', 'h']];
    expect(await screen.evaluate(async () => {
      const [keys, values] = await idb('readonly', (store) => [store.getAllKeys(), store.getAll()]) as [IDBValidKey[], [unknown, [object, { named: object }], string]];
      const { when, map, set, re, error, buffer, view, blob, file, named, picked } = values[0] as { when: Date; map: Map<Date, string>; set: Set<string>; re: RegExp; error: Error; buffer: ArrayBuffer; view: Uint8Array; blob: Blob; file: File; named: object; picked: Set<object> };
      const [first, second] = values[1];
      return {
        keys: keys.map((key) => Object.prototype.toString.call(key)), when: when.getTime(),
        map: [...map].map(([key, entry]) => [key.getTime(), entry]), set: [...set], re: String(re),
        error: [error.name, error.message], view: [...view], shared: [view.buffer === buffer, picked.has(named), first === second.named],
        blob: [blob.type, await blob.text()], file: [file.name, await file.text()], named: [Object.entries(named), Object.entries(first)], binary: values[2],
      };
    })).toEqual({
      keys: ['[object Date]', '[object String]', '[object ArrayBuffer]'], when: 1, map: [[2, 'two']], set: ['a'], re: '/a/gi', error: ['RangeError', 'bad'],
      view: [2, 3], shared: [true, true, true], blob: ['text/plain', 'hi'], file: ['f.txt', 'f'],
      named: [fields, fields], binary: 'binary',
    });
  }, 60_000);

  it.skipIf(!ready)('fails the storage save on an IndexedDB value it cannot restore, such as a CryptoKey', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    await screen.navigate('/idb');
    await screen.evaluate(async () => {
      const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      await idb('readwrite', (store) => { store.put(key, 'key'); });
      return null;
    });
    await expect(client.storage.get()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('CryptoKey') });
  }, 60_000);

  it.skipIf(!ready)('tells the page and the server the same user agent, the one its users know', async () => {
    const agents = async (options: { readonly userAgent?: string }) => {
      await using client = await launch(web({ browser, app: { url }, ...options }));
      await client.screen.navigate('/');
      return await client.screen.evaluate(async () => [navigator.userAgent, await fetch('/agent').then((response) => response.text()), 'userAgentData' in navigator]);
    };
    const own = expect.stringMatching(browser === 'webkit' ? /Version\/[\d.]+ Safari\/[\d.]+$/ : /Gecko\/\d+ Firefox\/[\d.]+$/);
    expect(await agents({})).toEqual([own, own, false]);
    expect(await agents({ userAgent: 'Mozilla/5.0 e2e' })).toEqual(['Mozilla/5.0 e2e', 'Mozilla/5.0 e2e', false]);
  }, 60_000);
});

describe.each(['chromium', 'firefox', 'webkit'] as const)('a %s page that navigates itself during a navigation', (browser) => {
  const ready = browser === 'chromium' || INSTALLED[browser];
  const followsChromiumRules = browser === 'chromium';
  let server: Server;
  let url = '';
  let own = '';
  let gate: ServerResponse | undefined;
  let asked: ServerResponse | undefined;
  let answersAsked = false;

  beforeAll(async () => {
    if (!ready) return;
    server = createServer((request, response) => {
      if (request.url === '/gate') {
        gate = response;
        return;
      }
      if (request.url === '/tried') {
        if (answersAsked) asked?.end('<h1>Asked</h1>');
        return void response.end();
      }
      response.setHeader('content-type', 'text/html; charset=utf-8');
      if (request.headers.referer !== undefined) return void response.end('<h1>Own</h1>');
      if (gate !== undefined) {
        asked = response;
        return void gate.end();
      }
      response.end(`<button>Go</button><script>
        fetch('/gate').catch(() => {}).then(() => {
          location.href = ${JSON.stringify(own)};
          return navigator.locks.request('navigation reached the browser', () => {});
        }).then(() => fetch('/tried')).catch(() => {});
      </script>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    if (!ready) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const open = async (target: string, options: { readonly answersAsked: boolean }) => {
    own = target;
    answersAsked = options.answersAsked;
    gate = undefined;
    asked = undefined;
    const client = await launch(web({ browser, app: { url } }));
    await client.screen.navigate('/page');
    await expect.poll(() => gate !== undefined).toBe(true);
    return client;
  };
  const shown = ({ screen }: Awaited<ReturnType<typeof open>>) => screen.evaluate(() => `${location.pathname} ${document.body.textContent}`);

  it.skipIf(!followsChromiumRules)('finishes reload() when the clicked page loads the same URL itself', async () => {
    await using client = await open('/page', { answersAsked: false });
    await client.screen.getByRole('button', { name: 'Go' }).click();
    await client.screen.reload();
    expect(await shown(client)).toBe('/page Own');
  }, 60_000);

  it.skipIf(!ready || browser === 'webkit').each([
    ['/asked', (): string => `navigation failed: net::ERR_ABORTED at ${url}/asked: the page replaced it with its own navigation to ${url}/own`],
    ['/asked?code=private', (): string => 'navigation to /asked failed: net::ERR_ABORTED: the page replaced it with its own navigation'],
  ] as const)('says the clicked page replaced navigate(%j)', async (target, message) => {
    await using client = await open('/own?token=secret', { answersAsked: false });
    await client.screen.getByRole('button', { name: 'Go' }).click();
    const failure = await client.screen.navigate(target).then(() => undefined, (cause: unknown) => cause);
    expect(failure).toMatchObject({
      code: 'ACTION_FAILED',
      message: message(),
    });
  }, 60_000);

  it.skipIf(!ready || browser !== 'firefox')('says where the clicked page went when it replaces reload()', async () => {
    await using client = await open('/own?token=secret', { answersAsked: false });
    await client.screen.getByRole('button', { name: 'Go' }).click();
    await expect(client.screen.reload()).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: `navigation failed: net::ERR_ABORTED at ${url}/page: the page replaced it with its own navigation to ${url}/own`,
    });
  }, 60_000);

  it.skipIf(!followsChromiumRules).each([
    ['navigate()', '/asked'],
    ['reload()', '/page'],
  ] as const)('finishes %s when a page nobody clicked navigates elsewhere', async (_name, target) => {
    await using client = await open('/own', { answersAsked: true });
    await (target === '/page' ? client.screen.reload() : client.screen.navigate(target));
    expect(await shown(client)).toBe(`${target} Asked`);
  }, 60_000);
});
