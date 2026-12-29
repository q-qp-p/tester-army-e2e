import { setTimeout } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { driverOf, call, focusOpened, openHandle, startWorker, type Driver, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 30_000 });

const NO_PAGE_BEFORE = { code: 'NOT_ACTIONABLE', message: 'the tab has no page to go back to' };
const NO_PAGE_AFTER = { code: 'NOT_ACTIONABLE', message: 'the tab has no page to go forward to' };

describe('history moves', () => {
  let app: FixtureApp;
  let worker: AnyWorker;

  beforeAll(async () => {
    app = await startFixtureApp();
    ({ worker } = await startWorker({ app: { url: `${app.url}/` } }));
  });

  afterAll(async () => {
    try {
      await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
    } finally {
      await app?.close();
    }
  });

  async function attempt(body: (browser: Driver, handle: AnySurface) => Promise<void>): Promise<void> {
    const opened = await openHandle(worker);
    try {
      await body(driverOf(opened.handle, [], { action: 30_000, test: 30_000 }), opened.handle);
    } finally {
      await opened.close();
    }
  }

  async function inPage(browser: Driver, script: string): Promise<void> {
    await browser.shown.evaluate(`(() => { ${script}; return null; })()`);
  }

  async function atFirstEntry(browser: Driver): Promise<string> {
    await browser.shown.navigate('/');
    if ((await browser.shown.evaluate(() => history.length)) > 1) await browser.shown.back();
    return browser.shown.url();
  }

  async function keepReplacingState(browser: Driver): Promise<void> {
    await inPage(browser, "setInterval(() => history.replaceState(history.state, ''), 16)");
  }

  describe('with no page to go to', () => {
    it('back on the first entry of a fresh tab fails and leaves the URL', async () => {
      await attempt(async (browser) => {
        const first = await atFirstEntry(browser);
        await expect(browser.shown.back()).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.shown.url()).toBe(first);
      });
    });

    it('screen.back on the first entry of a fresh tab fails and leaves the URL', async () => {
      await attempt(async (browser, handle) => {
        const first = await atFirstEntry(browser);
        await expect(handle.back(operation())).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.shown.url()).toBe(first);
      });
    });

    it('forward at the end of history after goto fails and leaves the URL', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await browser.shown.navigate('/form');
        await expect(browser.shown.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it('forward after pushState fails and leaves the pushed URL', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({}, '', '/next')");
        await expect(browser.shown.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        expect(await browser.shown.url()).toBe(`${app.url}/next`);
      });
    });

    it('back in a tab a target="_blank" link opened fails and leaves the URL', async () => {
      await attempt(async (browser, handle) => {
        await browser.shown.navigate('/');
        await focusOpened(handle, () => inPage(browser, "Object.assign(document.body.appendChild(document.createElement('a')), { href: '/form', target: '_blank' }).click()"));
        await expect(browser.shown.back()).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it('back in a tab window.open(url) opened fails and leaves the URL', async () => {
      await attempt(async (browser, handle) => {
        await browser.shown.navigate('/');
        await focusOpened(handle, () => inPage(browser, "window.open('/form')"));
        await expect(browser.shown.back()).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it('forward fails every time while the page keeps calling replaceState', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await keepReplacingState(browser);
        for (let round = 0; round < 50; round += 1) {
          await expect(browser.shown.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        }
        expect(await browser.shown.url()).toBe(`${app.url}/`);
      });
    });

    it('forward fails every time while the page keeps calling pushState', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "let count = 0; setInterval(() => history.pushState({}, '', `/pushed-${count += 1}`), 1)");
        for (let round = 0; round < 50; round += 1) {
          await expect(browser.shown.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        }
      });
    });
  });

  describe('to a page the tab has', () => {
    it('back from the first page a fresh tab loads goes to the about:blank it started on', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await browser.shown.back();
        expect(await browser.shown.url()).toBe('about:blank');
        await browser.shown.forward();
        expect(await browser.shown.url()).toBe(`${app.url}/`);
      });
    });

    it('back and forward land on the previous and next document', async () => {
      await attempt(async (browser, handle) => {
        await browser.shown.navigate('/');
        await browser.shown.navigate('/form');
        await browser.shown.back();
        expect(await browser.shown.url()).toBe(`${app.url}/`);
        await browser.shown.forward();
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
        await handle.back(operation());
        expect(await browser.shown.url()).toBe(`${app.url}/`);
      });
    });

    it('back and forward land on entries pushState added', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({}, '', '/next')");
        await browser.shown.back();
        expect(await browser.shown.url()).toBe(`${app.url}/`);
        await browser.shown.forward();
        expect(await browser.shown.url()).toBe(`${app.url}/next`);
      });
    });

    it('back to the entry before a pushState waits for the load the page still owes', async () => {
      await attempt(async (browser, handle) => {
        let release!: () => void;
        const released = new Promise<void>((resolve) => { release = resolve; });
        await browser.route('/gallery', (route) => route.fulfill({ contentType: 'text/html', body: '<img src="/cover.svg">' }));
        await browser.route('/cover.svg', async (route) => {
          await released;
          await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
        });
        try {
          await handle.navigate({ url: '/gallery', options: { waitUntil: 'domcontentloaded' } }, operation());
          await inPage(browser, "history.pushState({}, '', '/gallery?photo=1')");
          await expect(browser.shown.back({ timeout: 2_000 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
          expect(await browser.shown.url()).toBe(`${app.url}/gallery`);
        } finally {
          release();
          await browser.unrouteAll();
        }
      });
    });

    it('back and forward land on an entry pushState added at the same URL', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({ copy: true }, '', location.href)");
        await browser.shown.back();
        expect(await browser.shown.evaluate(() => history.state)).toBe(null);
        await browser.shown.forward();
        expect(await browser.shown.evaluate(() => history.state)).toEqual({ copy: true });
        expect(await browser.shown.url()).toBe(`${app.url}/`);
      });
    });

    it('back and forward land on fragment entries', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "location.hash = 'section'");
        await browser.shown.back();
        expect(await browser.shown.url()).toBe(`${app.url}/`);
        await browser.shown.forward();
        expect(await browser.shown.url()).toBe(`${app.url}/#section`);
      });
    });

    it('back lands on the page a redirect led to', async () => {
      await attempt(async (browser) => {
        app.redirects.set('/moved', '/form');
        await browser.shown.navigate('/moved');
        await browser.shown.navigate('/');
        await browser.shown.back();
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it('back to an entry whose popstate handler redirects passes and ends on the redirect', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({}, '', '/next'); addEventListener('popstate', () => location.replace('/form'))");
        await browser.shown.back();
        await expect.poll(() => browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it('back to an entry whose popstate handler pushes a new entry passes and ends on the pushed entry', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({}, '', '/next'); addEventListener('popstate', () => history.pushState({}, '', '#redirect'))");
        await browser.shown.back({ timeout: 5_000 });
        await expect.poll(() => browser.shown.url()).toBe(`${app.url}/#redirect`);
      });
    });

    it('back and forward between entries of one document pass every time while the page keeps calling replaceState', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(browser, "history.pushState({}, '', '/next')");
        await keepReplacingState(browser);
        for (let round = 0; round < 10; round += 1) {
          await browser.shown.back();
          await expect.poll(() => browser.shown.url()).toBe(`${app.url}/`);
          await browser.shown.forward();
          await expect.poll(() => browser.shown.url()).toBe(`${app.url}/next`);
        }
      });
    });

    it('back to another document that answers slowly passes while the page keeps calling replaceState', async () => {
      await attempt(async (browser) => {
        await browser.route('**/form', async (route) => {
          await setTimeout(80);
          await route.fulfill({ contentType: 'text/html', body: '<title>Slow form</title>' });
        });
        await browser.shown.navigate('/form');
        await browser.shown.navigate('/');
        await keepReplacingState(browser);
        await browser.shown.back();
        await expect.poll(() => browser.shown.title()).toBe('Slow form');
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it('forward supersedes a pending slow navigation', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await browser.shown.navigate('/form');
        await browser.shown.back();
        let arrived!: () => void;
        const requested = new Promise<void>((resolve) => { arrived = resolve; });
        let release!: () => void;
        const released = new Promise<void>((resolve) => { release = resolve; });
        await browser.route('**/slow', async (route) => {
          arrived();
          await released;
          await route.continue().catch(() => undefined);
        });
        try {
          await inPage(browser, "location.href = '/slow'");
          await requested;
          const [result] = await Promise.allSettled([browser.shown.forward()]);
          expect(result).toMatchObject({ status: 'fulfilled' });
          await expect.poll(() => browser.shown.url()).toBe(`${app.url}/form`);
        } finally {
          release();
        }
      });
    });

    it('navigate to a fragment of the current page supersedes a pending slow navigation and lands on the fragment', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        let arrived!: () => void;
        const requested = new Promise<void>((resolve) => { arrived = resolve; });
        let release!: () => void;
        const released = new Promise<void>((resolve) => { release = resolve; });
        await browser.route('**/slow', async (route) => {
          arrived();
          await released;
          await route.continue().catch(() => undefined);
        });
        try {
          await inPage(browser, "location.href = '/slow'");
          await requested;
          await browser.shown.navigate('/#settings');
          expect(await browser.shown.url()).toBe(`${app.url}/#settings`);
        } finally {
          release();
        }
      });
    });

    it('back with a budget too small to finish fails with OPERATION_TIMEOUT', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await browser.shown.navigate('/form');
        await expect(browser.shown.back({ timeout: 1 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      });
    });

    it('back and forward to an entry that now answers 204 or a download fail at once and stay', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/values');
        await browser.shown.navigate('/form');
        await browser.shown.navigate('/login');
        await browser.shown.back();
        await browser.route('**/values', (route) => route.fulfill({ status: 204 }));
        await browser.route('**/login', (route) => route.fulfill({ headers: { 'content-disposition': 'attachment; filename="login.csv"' }, body: 'a,b' }));
        const aborted = { code: 'ACTION_FAILED', message: expect.stringContaining('net::ERR_ABORTED') };
        await expect(browser.shown.back({ timeout: 10_000 })).rejects.toMatchObject(aborted);
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
        await expect(browser.shown.forward({ timeout: 10_000 })).rejects.toMatchObject(aborted);
        expect(await browser.shown.url()).toBe(`${app.url}/form`);
      });
    });

    it('back reaches a pushState entry after an iframe navigation shifted joint history', async () => {
      await attempt(async (browser) => {
        await browser.shown.navigate('/');
        await inPage(
          browser,
          `return new Promise((resolve) => {
            const frame = document.createElement('iframe');
            frame.src = '/form';
            frame.addEventListener('load', () => {
              frame.addEventListener('load', () => resolve(true), { once: true });
              setTimeout(() => frame.contentWindow.location.assign('/login'), 0);
            }, { once: true });
            document.body.append(frame);
          })`,
        );
        await inPage(browser, "history.pushState(null, '', '#step-1'); history.pushState(null, '', '#step-2');");
        await browser.shown.back();
        expect(await browser.shown.url()).toBe(`${app.url}/#step-1`);
      });
    });

    it('back and forward that move only an iframe wait for that iframe to load while other frames commit and replace state', async () => {
      await attempt(async (browser) => {
        await browser.route(/\/(form|login)$/, async (route) => {
          await setTimeout(300);
          await route.fulfill({ contentType: 'text/html', body: "<script>setInterval(() => history.replaceState(null, ''), 16)</script><img src=\"/late-font?ms=300\">" });
        });
        await browser.shown.navigate('/');
        await inPage(
          browser,
          `return new Promise((resolve) => {
            const frame = document.createElement('iframe');
            frame.id = 'moving';
            frame.src = '/form';
            frame.addEventListener('load', () => {
              frame.addEventListener('load', () => resolve(true), { once: true });
              setTimeout(() => frame.contentWindow.location.assign('/login'), 0);
            }, { once: true });
            document.body.append(frame);
          })`,
        );
        await inPage(browser, "setInterval(() => document.body.append(Object.assign(document.createElement('iframe'), { src: '/fresh' })), 20)");
        const frameState = () => browser.shown.evaluate(() => {
          const frame = (document.getElementById('moving') as HTMLIFrameElement).contentWindow;
          return frame === null ? null : `${frame.location.pathname} ${frame.document.readyState}`;
        });
        await browser.shown.back({ timeout: 10_000 });
        expect(await frameState()).toBe('/form complete');
        await browser.shown.forward({ timeout: 10_000 });
        expect(await frameState()).toBe('/login complete');
        expect(await browser.shown.url()).toBe(`${app.url}/`);
      });
    });
  });
});
