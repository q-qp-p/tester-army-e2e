import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { launch } from '@e2e-dev/core';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import {
  isLoopbackHost,
  navigationLabel,
  normalizeBaseUrl,
  printableUrl,
  redactUrlsInText,
  resolveNavigationUrl,
  sameSite,
  siteOf,
  urlMatches,
} from '@e2e-dev/core/lib/internal/urls';

describe('normalizeBaseUrl', () => {
  it('rejects userinfo, query, and fragment', () => {
    expect(() => normalizeBaseUrl('https://user:pw@example.test')).toThrow(/userinfo/);
    expect(() => normalizeBaseUrl('https://example.test/?q=1')).toThrow(/query/);
    expect(() => normalizeBaseUrl('https://example.test/#frag')).toThrow(/fragment/);
  });

  it('rejects plain HTTP for non-loopback hosts', () => {
    expect(() => normalizeBaseUrl('http://example.test')).toThrow(/loopback/);
    expect(normalizeBaseUrl('http://127.0.0.1:8080').origin).toBe('http://127.0.0.1:8080');
  });

  it('rejects port 0 everywhere', () => {
    expect(() => normalizeBaseUrl('http://127.0.0.1:0')).toThrow(/port 0 is not supported/);
    expect(() => normalizeBaseUrl('http://[::1]:0/app')).toThrow(/port 0 is not supported/);
    expect(() => normalizeBaseUrl('localhost:0/app')).toThrow(/port 0 is not supported/);
    expect(() => normalizeBaseUrl('https://app.test:0')).toThrow(/port 0 is not supported/);
  });

  it('suppresses potential first-segment userinfo in navigationLabel when base is unknown', () => {
    expect(navigationLabel('123:sample-password@orders/42')).toBe('');
    expect(navigationLabel('/demo-token@orders/42')).toBe('');
    expect(navigationLabel('https:/user:pass@host/x')).toBe('https://host/x');
    expect(navigationLabel('/orders/42?token=secret')).toBe('/orders/42');
    expect(navigationLabel('/orders/alice@example.com')).toBe('/orders/alice@example.com');
  });

  it('treats root-terminated localhost names as loopback, not remote HTTP', () => {
    for (const host of ['localhost.', 'app.localhost.']) {
      expect(isLoopbackHost(host)).toBe(true);
      expect(normalizeBaseUrl(`${host}:3000`).origin).toBe(`http://${host}:3000`);
      expect(normalizeBaseUrl(`http://${host}:3000`).origin).toBe(`http://${host}:3000`);
    }
    expect(isLoopbackHost('example.org.')).toBe(false);
    expect(() => normalizeBaseUrl('http://example.org.:3000')).toThrow(/loopback/);
    expect(isLoopbackHost('localhost..')).toBe(false);
  });

  it('rejects every scheme but http(s) and file', () => {
    expect(() => normalizeBaseUrl('javascript:alert(1)')).toThrow(/must be http\(s\)/);
    expect(() => normalizeBaseUrl('ftp:/server/path')).toThrow(/must be http\(s\)/);
  });

  it('infers https for a schemeless host and http for a schemeless loopback host', () => {
    expect(normalizeBaseUrl('tester.army').href).toBe('https://tester.army/');
    expect(normalizeBaseUrl('localhost:3000/app').href).toBe('http://localhost:3000/app');
    expect(normalizeBaseUrl('app.test:8443').origin).toBe('https://app.test:8443');
    expect(normalizeBaseUrl('http:/localhost:3000').origin).toBe('http://localhost:3000');
    expect(normalizeBaseUrl('127.0.0.1:8080/base/').basePath).toBe('/base/');
    expect(normalizeBaseUrl('[::1]:4000').origin).toBe('http://[::1]:4000');
    expect(() => normalizeBaseUrl('tester.army?q=1')).toThrow(/query/);
  });
});

describe('printableUrl', () => {
  it('drops userinfo, query, and fragment, any of which may carry a credential', () => {
    expect(printableUrl('http://user:pw@127.0.0.1:4310/health?token=abc#x')).toBe('http://127.0.0.1:4310/health');
    expect(printableUrl('http://127.0.0.1:4310')).toBe('http://127.0.0.1:4310/');
  });
});

describe('redactUrlsInText', () => {
  it('strips userinfo, query strings, and fragments from URLs inside error text', () => {
    expect(redactUrlsInText('navigating to https://user:secret@app.test/cb?token=xyz#frag failed.')).toBe('navigating to https://app.test/cb failed.');
    expect(redactUrlsInText('failed (myapp://callback?code=123), retry')).toBe('failed (myapp://callback), retry');
    expect(redactUrlsInText("failed at 'https://user:p'ass@app.test/x?t=1' now")).toBe("failed at 'https://app.test/x' now");
    expect(redactUrlsInText('net::ERR_ABORTED at https://idp.test/authorize?redirect_uri=https://app.test/cb&code=SECRET')).toBe('net::ERR_ABORTED at https://idp.test/authorize');
    expect(redactUrlsInText('navigation failed file:///tmp/app/missing.html?token=SECRET#FRAGMENT')).toBe('navigation failed file:///tmp/app/missing.html');
  });

  it.each([
    ['navigation to https://host:bad/cb?token=private failed.', 'navigation to <redacted-url> failed.'],
    ['redirect to /cb?token=PRIVATE failed', 'redirect to /cb failed'],
    ["redirect to '/cb#PRIVATE', then ../next?PRIVATE.", "redirect to '/cb', then ../next."],
    ['redirect to cb?user[token]=PRIVATE failed', 'redirect to cb failed'],
    ['redirect to //user:PRIVATE@sso.test/cb failed', 'redirect to //sso.test/cb failed'],
    ['tried https://clean.test/,https://user:PRIVATE@sso.test/', 'tried https://clean.test/,https://sso.test/'],
  ])('strips what may carry a credential from a malformed or relative URL in %j', (text, shown) => {
    expect(redactUrlsInText(text)).toBe(shown);
  });

  it.each([
    'page.goto: net::ERR_ABORTED at https://app.test/users/@ada',
    'cannot open http://localhost:99999/ or http://.',
    'No match for button#submit',
    'frame #3 detached; issue #12?',
    'expected /foo?/ to match',
  ])('leaves %j as written', (text) => {
    expect(redactUrlsInText(text)).toBe(text);
  });

  it('scrubs driver errors carrying redirected credential or token URLs even for a clean relative path', async () => {
    const LOCAL_APP = { url: 'http://127.0.0.1:8080' };
    let failMode: 'redirect' | 'relative' | 'malformed' | 'clean' = 'redirect';
    const { engine } = createFakeEngine({
      app: LOCAL_APP,
      onNavigate: () => {
        if (failMode === 'redirect') throw new Error('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://user:hunter2@sso.test/cb?token=secret123#frag');
        if (failMode === 'relative') throw new Error('redirect to /cb?token=secret123 failed');
        if (failMode === 'malformed') throw new Error('redirect to https://host:bad/cb?token=secret123 failed');
        throw new Error('page.goto: net::ERR_ABORTED at http://127.0.0.1:8080/ok');
      },
    });
    await using context = await launch(engine);
    const redacted = await context.screen.navigate('/auth').then(() => undefined, (cause: unknown) => cause as Error);
    expect(redacted?.message).toContain('ERR_CERT_AUTHORITY_INVALID');
    expect(redacted?.message).toContain('https://sso.test/cb');
    expect(`${redacted?.message ?? ''}\n${redacted?.stack ?? ''}`).not.toMatch(/hunter2|secret123|frag/);

    failMode = 'relative';
    await expect(context.screen.navigate('/auth')).rejects.toThrow('redirect to /cb failed');
    failMode = 'malformed';
    await expect(context.screen.navigate('/auth')).rejects.toThrow('redirect to <redacted-url> failed');

    failMode = 'clean';
    const clean = await context.screen.navigate('/ok').then(() => undefined, (cause: unknown) => cause as Error);
    expect(clean?.message).toContain('ERR_ABORTED');

    const { engine: dollarEngine } = createFakeEngine({
      app: LOCAL_APP,
      onNavigate: () => {
        throw new Error('failed at /$&?token=SECRET');
      },
    });
    await using dollarCtx = await launch(dollarEngine);
    const dollarErr = await dollarCtx.screen.navigate('/$&?token=SECRET').then(() => undefined, (cause: unknown) => cause as Error);
    expect(dollarErr?.message).not.toContain('SECRET');

    const { engine: deepEngine } = createFakeEngine({
      app: LOCAL_APP,
      onNavigate: () => {
        let err: Error = new Error('https://user:deepsecret@sso.test/cb');
        for (let i = 0; i < 8; i += 1) err = new AggregateError([err], 'wrapper');
        throw err;
      },
    });
    await using deepCtx = await launch(deepEngine);
    const deepErr = await deepCtx.screen.navigate('/auth').then(() => undefined, (cause: unknown) => cause as Error);
    expect(deepErr?.cause).toBeUndefined();
    expect(deepErr?.message).not.toContain('deepsecret');

    const { engine: noBaseEngine } = createFakeEngine({ app: {} });
    await using noBaseCtx = await launch(noBaseEngine);
    for (const bad of ['/cb?q=a b&token=SECRET', ' /user:SECRET@sso.test/cb?code=xyz ', '/cb?a="x"&token=SECRET']) {
      const err = await noBaseCtx.screen.navigate(bad).then(() => undefined, (cause: unknown) => cause as Error);
      expect(err?.message).not.toMatch(/SECRET|code=xyz/);
    }
  });
});

describe('isLoopbackHost', () => {
  it('accepts localhost, *.localhost, 127.0.0.0/8, and ::1', () => {
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('app.localhost')).toBe(true);
    expect(isLoopbackHost('127.1.2.3')).toBe(true);
    expect(isLoopbackHost('example.test')).toBe(false);
  });
});

describe('a file app URL', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-file-app-'));
  mkdirSync(path.join(directory, 'site', 'pages'), { recursive: true });
  for (const file of ['site/index.html', 'site/pages/about.html', 'site/..notes.html', 'secret.html']) writeFileSync(path.join(directory, file), '<p>hi</p>');
  symlinkSync(directory, path.join(directory, 'site', 'up'));
  symlinkSync(path.join(directory, 'secret.html'), path.join(directory, 'site', 'linked.html'));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  const at = (file: string): string => pathToFileURL(path.join(directory, file)).href;
  const base = normalizeBaseUrl(at('site/index.html'));
  const denied = (message: RegExp) => expect.objectContaining({ code: 'POLICY_DENIED', message: expect.stringMatching(message) });

  it('names one file on this machine, with an origin no other URL has', () => {
    expect(base.href).toBe(at('site/index.html'));
    expect(base.origin).toBe('file://');
    expect(normalizeBaseUrl(at('site/index.html').replace('file:///', 'file:/')).href).toBe(base.href);
    expect(normalizeBaseUrl(at('site/index.html').replace('file://', 'file://localhost')).href).toBe(base.href);
    expect(normalizeBaseUrl(at('site/not-built-yet.html')).href).toBe(at('site/not-built-yet.html'));
  });

  it('refuses a host, a directory, a query, and a fragment', () => {
    const refused = (message: RegExp) => expect.objectContaining({ code: 'INVALID_APP_URL', message: expect.stringMatching(message) });
    expect(() => normalizeBaseUrl('file://fileserver/share/index.html')).toThrow(refused(/with no host/));
    expect(() => normalizeBaseUrl(`${at('site')}/`)).toThrow(refused(/not a directory/));
    expect(() => normalizeBaseUrl(at('site'))).toThrow(refused(/not a directory/));
    expect(() => normalizeBaseUrl(`${at('site/index.html')}?tab=1`)).toThrow(refused(/query/));
    expect(() => normalizeBaseUrl(`${at('site/index.html')}#top`)).toThrow(refused(/fragment/));
  });

  it('navigates to a file in the app file\'s directory or below it', () => {
    expect(resolveNavigationUrl('pages/about.html', base).url).toBe(at('site/pages/about.html'));
    expect(resolveNavigationUrl('index.html?tab=2#top', base).url).toBe(`${at('site/index.html')}?tab=2#top`);
    expect(resolveNavigationUrl(at('site/pages/about.html'), base).url).toBe(at('site/pages/about.html'));
    expect(resolveNavigationUrl('https://other.test/x', base).url).toBe('https://other.test/x');
    expect(resolveNavigationUrl('..notes.html', base).url).toBe(at('site/..notes.html'));
    expect(resolveNavigationUrl('pages/new.html', base).url).toBe(at('site/pages/new.html'));
  });

  it.each([
    ['up/secret.html'],
    ['linked.html'],
    ['up/site/../secret.html'],
    ['pages/a%00b.html'],
    [`pages/${'a'.repeat(300)}.html`],
    ['../secret.html'],
    ['pages/../../secret.html'],
    ['/etc/passwd'],
    ['file:///etc/passwd'],
    ['..%2fsecret.html'],
    ['pages/..%2F..%2Fsecret.html'],
    ['%2e%2e/secret.html'],
    ['file://fileserver/share/index.html'],
  ])('denies %j: outside the directory', (input) => {
    expect(() => resolveNavigationUrl(input, base)).toThrow(denied(/stays in the directory of the app's file/));
  });

  it.each([['pages'], ['pages/'], ['.'], ['./'], ['up/site/pages']])('denies the directory %j: its listing links to its parent', (input) => {
    expect(() => resolveNavigationUrl(input, base)).toThrow(denied(/not a directory|stays in the directory/));
  });

  it('keeps every wrapper scheme denied', () => {
    expect(() => resolveNavigationUrl(`view-source:${at('site/index.html')}`, base)).toThrow(denied(/forbidden URL scheme: view-source:/));
    expect(() => resolveNavigationUrl('data:text/html,x', base)).toThrow(denied(/forbidden URL scheme: data:/));
  });

  it('stays denied on a target whose app is not a file', () => {
    const web = normalizeBaseUrl('http://localhost:3000/app/');
    expect(() => resolveNavigationUrl(at('site/index.html'), web)).toThrow(denied(/forbidden URL scheme: file:/));
    expect(() => resolveNavigationUrl(at('site/index.html'), undefined)).toThrow(denied(/forbidden URL scheme: file:/));
  });
});

describe('resolveNavigationUrl', () => {
  const base = normalizeBaseUrl('http://localhost:3000/app/');

  it('resolves relative paths against the base', () => {
    expect(resolveNavigationUrl('/billing', base).url).toBe('http://localhost:3000/billing');
    expect(resolveNavigationUrl('settings', base).url).toBe('http://localhost:3000/app/settings');
  });

  it.each([
    ['view-source:file:///etc/passwd', 'view-source:'],
    ['view-source:http://localhost:3000/', 'view-source:'],
    ['VIEW-SOURCE:file:///etc/passwd', 'view-source:'],
    ['\tview-source:file:///etc/passwd\n', 'view-source:'],
    ['view-\tsource:file:///etc/passwd', 'view-source:'],
    [' file:///etc/passwd', 'file:'],
    ['blob:http://localhost:3000/0b7c4c1e', 'blob:'],
    ['filesystem:http://localhost:3000/temporary/x', 'filesystem:'],
    ['chrome://version', 'chrome:'],
    ['about:blank#x', 'about:'],
    ['about:blank?x', 'about:'],
    ['about:srcdoc', 'about:'],
    ['myapp://orders/42', 'myapp:'],
    ['data:text/html,x', 'data:'],
    ['javascript:alert(1)', 'javascript:'],
  ])('denies %j: only http(s) is navigable', (input, scheme) => {
    expect(() => resolveNavigationUrl(input, base)).toThrowError(
      expect.objectContaining({ code: 'POLICY_DENIED', message: `forbidden URL scheme: ${scheme}` }),
    );
    expect(() => resolveNavigationUrl(input, undefined)).toThrowError(expect.objectContaining({ code: 'POLICY_DENIED' }));
  });

  it('reads a percent-encoded scheme as a path, not a scheme', () => {
    expect(resolveNavigationUrl('view-source%3Afile:///etc/passwd', base).url).toBe('http://localhost:3000/app/view-source%3Afile:///etc/passwd');
    expect(resolveNavigationUrl('%66ile:///etc/passwd', base).url).toBe('http://localhost:3000/app/%66ile:///etc/passwd');
  });

  it('admits exactly about:blank, which loads nothing', () => {
    expect(resolveNavigationUrl('about:blank', base).url).toBe('about:blank');
    expect(resolveNavigationUrl(' ABOUT:blank ', undefined).url).toBe('about:blank');
  });

  it('admits http(s) in any case and with surrounding whitespace', () => {
    expect(resolveNavigationUrl('HTTPS://Other.test/x', base).url).toBe('https://other.test/x');
    expect(resolveNavigationUrl('  http://localhost:3000/a ', base).url).toBe('http://localhost:3000/a');
    expect(resolveNavigationUrl('//other.test/x', base).url).toBe('http://other.test/x');
  });
});

describe('siteOf and sameSite', () => {
  it('reads the registrable domain without a public suffix list', () => {
    expect(siteOf('auth.tester.army')).toBe('tester.army');
    expect(siteOf('a.b.app.example.com')).toBe('example.com');
    expect(siteOf('shop.example.co.uk')).toBe('example.co.uk');
    expect(siteOf('example.co.uk')).toBe('example.co.uk');
    expect(siteOf('Example.COM')).toBe('example.com');
  });

  it('treats loopback names and IP literals as sites of their own', () => {
    expect(siteOf('localhost')).toBe('localhost');
    expect(siteOf('app.localhost')).toBe('app.localhost');
    expect(siteOf('127.0.0.1')).toBe('127.0.0.1');
    expect(siteOf('[::1]')).toBe('[::1]');
  });

  it('compares a URL to a site by host alone, and puts an unparseable URL off every site', () => {
    expect(sameSite('https://auth.tester.army/login', 'tester.army')).toBe(true);
    expect(sameSite('http://127.0.0.1:4000/api', '127.0.0.1')).toBe(true);
    expect(sameSite('http://localhost:4000/', '127.0.0.1')).toBe(false);
    expect(sameSite('https://evil.test/', 'tester.army')).toBe(false);
    expect(sameSite('null', 'tester.army')).toBe(false);
  });
});

describe('urlMatches', () => {
  const base = normalizeBaseUrl('http://localhost:3000');

  it('compares a string exactly after resolving it against the base, and tests a regexp against the whole URL', () => {
    expect(urlMatches('http://localhost:3000/billing', '/billing', base.href)).toBe(true);
    expect(urlMatches('http://localhost:3000/a', 'http://localhost:3000/a/../a', base.href)).toBe(true);
    expect(urlMatches('http://localhost:3000/a?x=1', '/a', base.href)).toBe(false);
    expect(urlMatches('http://localhost:3000/beta/board', /beta/, base.href)).toBe(true);
  });

  it('ignoreCase folds a string comparison and sets or clears the i flag of a regexp', () => {
    expect(urlMatches('http://localhost:3000/Billing', '/billing', base.href)).toBe(false);
    expect(urlMatches('http://localhost:3000/Billing', '/billing', base.href, true)).toBe(true);
    expect(urlMatches('http://localhost:3000/Billing', /billing$/, base.href, true)).toBe(true);
    expect(urlMatches('http://localhost:3000/Billing', /billing$/i, base.href)).toBe(true);
    expect(urlMatches('http://localhost:3000/Billing', /billing$/i, base.href, false)).toBe(false);
  });

  it('rejects a predicate instead of matching every URL', () => {
    const predicate = ((url: URL) => url.pathname === '/other') as unknown as RegExp;
    expect(() => urlMatches('http://localhost:3000/items', predicate, base.href)).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );
  });
});
