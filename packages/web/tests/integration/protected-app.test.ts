import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { web, type WebAppBaseOptions, type WebEngine, type WebOptions } from '../../src/index.ts';
import { PROTECTED_CREDENTIAL, startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { driverOf, testPage, call, openHandle, startWorker, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 30_000 });

interface Booted {
  readonly engine: WebEngine;
  readonly worker: AnyWorker;
  readonly handle: AnySurface;
}

type Credential = { readonly username: string; readonly password: string };

async function withContext(
  { headers, credentialOrigins, ...options }: Omit<WebOptions, 'app'> & Pick<WebAppBaseOptions, 'headers' | 'credentialOrigins'>,
  app: FixtureApp,
  body: (context: Booted) => Promise<void>,
  basicAuth?: Credential,
): Promise<void> {
  const engine = web({ ...options, app: { url: app.url, basicAuth, headers, credentialOrigins } });
  const { worker } = await startWorker(engine);
  try {
    const { handle } = await openHandle(worker);
    await body({ engine, worker, handle });
  } finally {
    await worker.dispose({ signal: AbortSignal.timeout(30_000) });
  }
}

async function headingAt({ handle }: Booted, url: string): Promise<string> {
  await handle.navigate({ url }, operation());
  const nodes = await handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } },
    operation(),
  );
  return nodes[0]?.name ?? '';
}

describe('app.headers and app.basicAuth', () => {
  let app: FixtureApp;
  let other: FixtureApp;
  let otherPort: string;
  let otherSite: string;

  beforeAll(async () => {
    [app, other] = await Promise.all([startFixtureApp(), startFixtureApp()]);
    otherPort = other.url;
    otherSite = other.url.replace('127.0.0.1', 'localhost');
  });

  afterAll(async () => {
    await Promise.all([app.close(), other.close()]);
  });

  it('sends the headers to the app\'s origin only, on every context of the worker', async () => {
    await withContext({ headers: { 'X-Fixture-Header': 'let-me-in', 'Sec-GPC': '1', DNT: '1' } }, app, async (context) => {
      expect(await headingAt(context, `${app.url}/headers`)).toBe('let-me-in');
      expect(await headingAt(context, `${app.url}/headers?name=sec-gpc`)).toBe('1');
      expect(await headingAt(context, `${app.url}/headers?name=dnt`)).toBe('1');
      expect(await headingAt(context, `${otherPort}/headers`)).toBe('none');
      expect(await headingAt(context, `${otherSite}/headers?name=sec-gpc`)).toBe('none');
      expect(await headingAt(context, `${otherSite}/headers`)).toBe('none');
      await context.handle.reset(operation());
      expect(await headingAt(context, `${app.url}/headers`)).toBe('let-me-in');
      const { handle, close } = await openHandle(context.worker);
      try {
        const beside = { ...context, handle };
        expect(await headingAt(beside, `${app.url}/headers`)).toBe('let-me-in');
        expect(await headingAt(beside, `${otherSite}/headers`)).toBe('none');
      } finally {
        await close();
      }
    });
  });

  it('sends the headers to an origin credentialOrigins lists, and no other', async () => {
    await withContext({ headers: { 'x-fixture-header': 'listed' }, credentialOrigins: [`${otherPort}/`] }, app, async (context) => {
      expect(await headingAt(context, `${otherPort}/headers`)).toBe('listed');
      expect(await headingAt(context, `${otherSite}/headers`)).toBe('none');
    });
  });

  it('sends the headers on the redirect hops that land on an allowed origin, and no other', async () => {
    app.redirects.set('/to-app', `${app.url}/headers`);
    app.redirects.set('/to-listed', `${otherPort}/headers`);
    app.redirects.set('/to-unlisted', `${otherSite}/headers`);
    app.redirects.set('/away-and-back', `${otherSite}/to-app`);
    app.redirects.set('/away-back-and-away', `${otherSite}/to-app-and-away`);
    other.redirects.set('/to-app', `${app.url}/headers`);
    other.redirects.set('/to-app-and-away', `${app.url}/to-unlisted`);
    other.redirects.set('/to-app-origin', `${app.url}/headers?name=origin`);
    await withContext({ headers: { 'X-Fixture-Header': 'per-hop' }, credentialOrigins: [otherPort] }, app, async (context) => {
      await context.handle.navigate({ url: app.url }, operation());
      const page = await testPage(context.handle);
      const origin = (url: string) => page.evaluate((target) => fetch(target).then((response) => response.text()), url);
      expect(await origin(`${otherSite}/to-app-origin`)).toContain('>null<');
      expect(await origin(`${otherPort}/to-app-origin`)).toContain('>null<');
      expect(await headingAt(context, `${app.url}/to-app`)).toBe('per-hop');
      expect(await headingAt(context, `${app.url}/to-listed`)).toBe('per-hop');
      expect(await headingAt(context, `${app.url}/to-unlisted`)).toBe('none');
      expect(await headingAt(context, `${app.url}/away-and-back`)).toBe('per-hop');
      expect(await headingAt(context, `${app.url}/away-back-and-away`)).toBe('none');
      expect(await headingAt(context, `${otherSite}/to-app`)).toBe('per-hop');
    });
  });

  it('scopes the headers to each redirect hop of a web worker request too', async () => {
    app.redirects.set('/to-listed', `${otherPort}/headers`);
    app.redirects.set('/to-unlisted', `${otherSite}/headers`);
    await withContext({ headers: { 'x-fixture-header': 'from-worker' }, credentialOrigins: [otherPort] }, app, async (context) => {
      await context.handle.navigate({ url: app.url }, operation());
      const page = await testPage(context.handle);
      const fetched = (url: string) => page.evaluate((target) => new Promise<string>((resolve) => {
        const source = `fetch(${JSON.stringify(target)}).then((r) => r.text()).then(postMessage, (cause) => postMessage(String(cause)))`;
        const worker = new Worker(URL.createObjectURL(new Blob([source])));
        worker.addEventListener('message', ({ data }) => resolve(data as string));
      }), url);
      expect(await fetched(`${app.url}/to-listed`)).toContain('>from-worker<');
      expect(await fetched(`${app.url}/to-unlisted`)).toContain('>none<');
    });
  });

  it('keeps the headers on a request a test route lets through', async () => {
    await withContext({ headers: { 'x-fixture-header': 'through-the-route' } }, app, async (context) => {
      let routed = 0;
      await driverOf(context.handle).route('**/headers', async (route) => {
        routed += 1;
        await route.fallback();
      });
      expect(await headingAt(context, `${app.url}/headers`)).toBe('through-the-route');
      expect(routed).toBe(1);
    });
  });

  it('blocks service workers under headers, since routing never sees a worker\'s requests', async () => {
    const registrations = async (): Promise<number> => {
      await navigator.serviceWorker.register('/sw.js').catch(() => undefined);
      return (await navigator.serviceWorker.getRegistrations()).length;
    };
    await withContext({}, app, async (plain) => {
      await headingAt(plain, `${app.url}/`);
      expect(await (await testPage(plain.handle)).evaluate(registrations)).toBe(1);
    });
    await withContext({ headers: { 'x-fixture-header': 'no-workers' } }, app, async (context) => {
      await headingAt(context, `${app.url}/`);
      expect(await (await testPage(context.handle)).evaluate(registrations)).toBe(0);
    });
  });

  it('answers a basic-auth challenge from the app\'s origin only', async () => {
    await withContext({}, app, async (unauthenticated) => {
      expect(await headingAt(unauthenticated, `${app.url}/protected`)).toBe('Unauthorized');
    });
    await withContext({}, app, async (context) => {
      expect(await headingAt(context, `${app.url}/protected`)).toBe('Protected');
      expect(await headingAt(context, `${otherPort}/protected`)).toBe('Unauthorized');
      expect(await headingAt(context, `${otherSite}/protected`)).toBe('Unauthorized');
      app.redirects.set('/to-other-protected', `${otherPort}/protected`);
      expect(await headingAt(context, `${app.url}/to-other-protected`)).toBe('Unauthorized');
      const { handle, close } = await openHandle(context.worker);
      try {
        expect(await headingAt({ ...context, handle }, `${app.url}/protected`)).toBe('Protected');
        expect(await headingAt({ ...context, handle }, `${otherPort}/protected`)).toBe('Unauthorized');
      } finally {
        await close();
      }
    }, PROTECTED_CREDENTIAL);
  });

  it('uses the service URL for navigation and limits Basic credentials to that origin', async () => {
    const engine = web({ app: { service: 'frontend', basicAuth: PROTECTED_CREDENTIAL } });
    const services = { frontend: { url: app.url } };
    await engine.provision!({
      runId: 'run', targetName: 'web', demand: 1, projectRoot: process.cwd(),
      headed: false, signal: AbortSignal.timeout(30_000), onEvent: () => {},
    });
    const { worker } = await startWorker(engine, { services });
    try {
      const { handle } = await openHandle(worker);
      expect(handle.baseUrl).toBe(`${app.url}/`);
      expect(await headingAt({ engine, worker, handle }, '/protected')).toBe('Protected');
      expect(await headingAt({ engine, worker, handle }, `${otherPort}/protected`)).toBe('Unauthorized');
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });

  it('keeps the challenge\'s cookie when route.fetch answers it, so the retry carries the cookie', async () => {
    await withContext({}, app, async (context) => {
      const driver = driverOf(context.handle);
      let retried: string | undefined;
      await driver.route('**/protected', async (route) => {
        const upstream = await route.fetch();
        retried = upstream.headers['x-fixture-cookie'];
        await route.fulfill({ status: upstream.status, headers: { 'content-type': 'text/html' }, body: await upstream.body() });
      });
      expect(await headingAt(context, `${app.url}/protected`)).toBe('Protected');
      expect(retried).toBe('affinity=blue');
      expect((await driver.cookies()).map(({ name, value }) => `${name}=${value}`)).toEqual(['affinity=blue']);
    }, PROTECTED_CREDENTIAL);
  });

  it('answers a challenge from an origin credentialOrigins lists, and no other', async () => {
    await withContext({ credentialOrigins: [otherPort] }, app, async (context) => {
      expect(await headingAt(context, `${app.url}/protected`)).toBe('Protected');
      expect(await headingAt(context, `${otherPort}/protected`)).toBe('Protected');
      expect(await headingAt(context, `${otherSite}/protected`)).toBe('Unauthorized');
    }, PROTECTED_CREDENTIAL);
  });

  it('turns the HTTP cache off under basicAuth, so a fresh entry does not answer a later fetch', async () => {
    await withContext({}, app, async (context) => {
      await context.handle.navigate({ url: app.url }, operation());
      const page = await testPage(context.handle);
      const answered = () => page.evaluate(() => fetch('/fresh').then((response) => response.ok, () => false));
      expect(await answered()).toBe(true);
      await driverOf(context.handle).setNetwork('offline');
      expect(await answered()).toBe(false);
    }, PROTECTED_CREDENTIAL);
  });

  it('reports the configured user agent to the page, after a context reset too', async () => {
    await withContext({ userAgent: 'Mozilla/5.0 e2e-probe agent' }, app, async (context) => {
      await context.handle.navigate({ url: app.url }, operation());
      const userAgent = async () => (await testPage(context.handle)).evaluate(() => navigator.userAgent);
      expect(await userAgent()).toBe('Mozilla/5.0 e2e-probe agent');
      await context.handle.reset(operation());
      await context.handle.navigate({ url: app.url }, operation());
      expect(await userAgent()).toBe('Mozilla/5.0 e2e-probe agent');
    });
  });

  it('runs the page in the configured locale and time zone, after a context reset too', async () => {
    await withContext({ locale: 'de-DE', timezoneId: 'Asia/Tokyo' }, app, async (context) => {
      const read = async () =>
        (await testPage(context.handle)).evaluate(() => ({
          language: navigator.language,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          offset: new Date('2026-01-01T00:00:00Z').getTimezoneOffset(),
        }));
      const expected = { language: 'de-DE', timeZone: 'Asia/Tokyo', offset: -540 };
      await context.handle.navigate({ url: app.url }, operation());
      expect(await read()).toEqual(expected);
      await context.handle.reset(operation());
      await context.handle.navigate({ url: app.url }, operation());
      expect(await read()).toEqual(expected);
    });
  });
});
