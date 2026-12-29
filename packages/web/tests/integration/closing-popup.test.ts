import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, prepare, type PreparedEngine } from '@e2e-dev/core';
import { web } from '../../src/index.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';

const ROUTES: Readonly<Record<string, string>> = {
  '/opener': `<!doctype html>
    <button onclick="window.open('/popup', '_blank')">Open</button>
    <button onclick="window.open('/covered', '_blank')">Open covered</button>
    <button onclick="window.open('/disabled', '_blank')">Open disabled</button>
    <button onclick="window.open('/pointer', '_blank')">Open pointer</button>`,
  '/pointer': `<!doctype html>
    <style>body{margin:0}button{display:block;width:100px;height:40px}</style>
    <button onclick="window.close()">Close</button>
    <button onmousedown="window.close()">Close on press</button>
    <input aria-label="Note" onkeydown="if (event.key === 'Enter') window.close()">`,
  '/covered': `<!doctype html>
    <label><input type="checkbox" onmouseover="document.getElementById('cover').style.display = 'block'">Covered</label>
    <div id="cover" style="display:none;position:fixed;inset:0"></div>
    <script>setTimeout(() => window.close(), 1000)</script>`,
  '/disabled': `<!doctype html>
    <label><input type="checkbox" disabled>Disabled</label>
    <script>setTimeout(() => window.close(), 1000)</script>`,
  '/popup': `<!doctype html>
    <label><input type="checkbox" onchange="window.close()">Done</label>
    <label><input type="checkbox" onchange="window.close()"><span>Span done</span></label>
    <label><input type="radio" name="pick" onchange="window.close()">Radio done</label>
    <label><input type="checkbox" checked onchange="window.close()">Keep open</label>
    <label><input type="checkbox" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">Refuse</label>
    <label><input type="checkbox" onclick="event.preventDefault(); window.close()">Refuse now</label>
    <label><input type="checkbox" onchange="this.checked = false; window.close()">Revert</label>
    <label><input type="checkbox" class="window-revert">Revert on window</label>
    <label><input type="checkbox" onclick="this.dispatchEvent(new Event('change', { bubbles: true })); event.preventDefault(); window.close()">Send own change</label>
    <div id="host"></div>
    <script>
      window.addEventListener('change', (event) => {
        if (!event.target.classList.contains('window-revert')) return;
        event.target.checked = false;
        window.close();
      });
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
        '<label><input type="checkbox" onchange="window.close()">Shadow done</label>';
    </script>`,
};

type Screen = Awaited<ReturnType<typeof launch>>['screen'];

const CLOSING_CHANGES: readonly (readonly [string, (popup: Screen) => Promise<void>])[] = [
  ['check', (popup) => popup.getByRole('checkbox', 'Done').check()],
  ['uncheck', (popup) => popup.getByRole('checkbox', 'Keep open').uncheck()],
  ['shadow root', (popup) => popup.getByRole('checkbox', 'Shadow done').check()],
  ['label text', (popup) => popup.getByText('Done').check()],
  ['span in a label', (popup) => popup.getByText('Span done').check()],
  ['radio', (popup) => popup.getByRole('radio', 'Radio done').check()],
];

describe('a popup tab a checkbox closes', () => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });

  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    prepared = prepare(web({ app: { url: `http://127.0.0.1:${address.port}` } }));
  });

  afterAll(async () => {
    try {
      await prepared?.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('treats a check or an uncheck whose change closes its own popup tab as done', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const [label, change] of CLOSING_CHANGES) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      const [result] = await Promise.allSettled([change(popup)]);
      expect(result, label).toMatchObject({ status: 'fulfilled', value: undefined });
      expect(await session.screens(), label).toHaveLength(1);
    }
  });

  it('fails a check whose box refuses the click or is set back as its popup tab closes', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const box of ['Refuse', 'Refuse now', 'Revert', 'Revert on window', 'Send own change']) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', box).check(), box).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });

  it('fails a check whose popup tab closes before its click goes out, while a cover blocks it or it stays disabled', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open covered').click());
    await expect(popup.getByRole('checkbox', 'Covered').check()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    for (const box of [(screen: Screen) => screen.getByRole('checkbox', 'Disabled'), (screen: Screen) => screen.getByText('Disabled')]) {
      const shown = await session.waitForScreen(() => session.screen.getByRole('button', 'Open disabled').click());
      await expect(box(shown).check()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    }
  });

  it('applies setNetwork and a route to the tabs still open right after a popup tab closes', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const answered = () => fetch('/opener', { cache: 'no-store' }).then((response) => response.status, () => 'offline');
    const closePopup = async () => {
      await session.waitForScreen(async () => { await session.screen.evaluate(() => { Object.assign(window, { popup: window.open('/popup', '_blank') }); return null; }); });
      await session.screen.evaluate(() => { (window as unknown as { popup: Window }).popup.close(); return null; });
    };
    for (let run = 0; run < 5; run += 1) {
      await closePopup();
      await expect(session.setNetwork('offline'), `run ${run}`).resolves.toBeUndefined();
      expect(await session.screen.evaluate(answered), `run ${run}`).toBe('offline');
      await session.setNetwork('online');
      await closePopup();
      await expect(session.route('**/opener', (route) => route.fulfill({ status: 202 })), `run ${run}`).resolves.toBeUndefined();
      expect(await session.screen.evaluate(answered), `run ${run}`).toBe(202);
      await session.unroute('**/opener');
    }
  });

  it('keeps the opener offline when a popup opens or closes while setNetwork is offline', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    await session.screen.evaluate(() => {
      const heard: string[] = [];
      Object.assign(window, { heard });
      for (const type of ['offline', 'online']) addEventListener(type, () => { heard.push(type); });
      return null;
    });
    const openPopup = () => session.waitForScreen(async () => { await session.screen.evaluate(() => { Object.assign(window, { popup: window.open('/popup', '_blank') }); return null; }); });
    const staysOffline = async (change: () => Promise<unknown>, label: string) => {
      await session.screen.evaluate(() => { (window as unknown as { heard: string[] }).heard.length = 0; return null; });
      await change();
      await expect.poll(() => session.screen.evaluate(() => (window as unknown as { heard: string[] }).heard.includes('online')), { message: label, timeout: 10_000 }).toBe(true);
      await expect.poll(() => session.screen.evaluate(() => navigator.onLine), { message: label, timeout: 10_000 }).toBe(false);
    };
    await openPopup();
    await session.setNetwork('offline');
    await staysOffline(() => session.screen.evaluate(() => { (window as unknown as { popup: Window }).popup.close(); return null; }), 'close');
    await staysOffline(openPopup, 'open');
  });

  it('treats a mouse click at a point that closes its own popup tab, on the click or on the press, as done', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const point of [{ x: 50, y: 20 }, { x: 50, y: 60 }]) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open pointer').click());
      await expect(popup.tapAt(point), `${point.y}`).resolves.toBeUndefined();
      await expect.poll(async () => (await session.screens()).length, { message: `${point.y}` }).toBe(1);
    }
  });

  it('treats a screen.keyboard.press whose key closes its own popup tab as done', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open pointer').click());
    await popup.getByRole('textbox', 'Note').focus();
    await expect(popup.keyboard.press('Enter')).resolves.toBeUndefined();
    await expect.poll(async () => (await session.screens()).length).toBe(1);
  });
});

describe('a popup tab a checkbox in an out-of-process frame closes', () => {
  const server = createServer((request, response) => {
    const port = request.socket.localPort;
    const pages: Readonly<Record<string, string>> = {
      '/opener': `<!doctype html><button onclick="window.open('/framed', '_blank')">Open framed</button>`,
      '/framed': `<!doctype html><iframe src="http://localhost:${port}/box"></iframe>`,
      '/box': `<!doctype html>
        <label><input type="checkbox" onchange="top.close()">Framed done</label>
        <label><input type="checkbox" onclick="event.preventDefault(); top.close()">Framed refuse</label>`,
    };
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(pages[request.url ?? '/'] ?? 'not found');
  });

  let chrome: RemoteChrome;
  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    chrome = await launchRemoteChrome(['--site-per-process']);
    prepared = prepare(web({ connect: { cdpEndpoint: () => chrome.endpoint }, app: { url: `http://127.0.0.1:${address.port}` } }));
  }, 60_000);

  afterAll(async () => {
    try {
      await prepared?.dispose();
      if (chrome !== undefined) await closeRemoteChrome(chrome);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('treats a check whose change closes the popup tab from the frame as done, and fails one whose box refuses the click', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (let run = 0; run < 5; run += 1) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open framed').click());
      await expect(popup.frameLocator('iframe').getByRole('checkbox', 'Framed done').check(), `run ${run}`).resolves.toBeUndefined();
      expect(await session.screens(), `run ${run}`).toHaveLength(1);
    }
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open framed').click());
    await expect(popup.frameLocator('iframe').getByRole('checkbox', 'Framed refuse').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  }, 60_000);
});

describe('a browser that goes away while a check waits for its box', () => {
  let chrome: RemoteChrome;
  const server = createServer((request, response) => {
    if (request.url === '/gone') void closeRemoteChrome(chrome);
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><label><input type="checkbox" onclick="event.preventDefault(); fetch('/gone')">Gone</label>`);
  });

  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    chrome = await launchRemoteChrome();
    prepared = prepare(web({ connect: { cdpEndpoint: () => chrome.endpoint }, app: { url: `http://127.0.0.1:${address.port}` } }));
  }, 60_000);

  afterAll(async () => {
    try {
      await prepared?.dispose();
      if (chrome !== undefined) await closeRemoteChrome(chrome);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails a check with the error of the lost browser, not as a box that did not change', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/');
    await expect(session.screen.getByRole('checkbox', 'Gone').check()).rejects.toMatchObject({
      message: expect.stringContaining('the tab closed'),
    });
  }, 60_000);
});
