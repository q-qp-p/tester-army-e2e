import { describe, expect, it } from 'vitest';
import { contextSettings } from '../../src/options.ts';
import { webSettings } from '../../src/worker.ts';
import { web, type WebOptions } from '../../src/index.ts';
import { configuredHeadersFor, credentialOrigins } from '../../src/protected-app.ts';

describe('per-context web options', () => {
  it('checks overrides against the shared browser settings and rejects engine-only keys', () => {
    const settings = webSettings({ deviceScaleFactor: 2 }, { headers: { 'Accept-Language': 'en' } }, undefined);
    expect(() => contextSettings(settings, { locale: 'de-DE' })).toThrow(/accept-language/);
    expect(() => contextSettings(settings, { viewport: null })).toThrow(/deviceScaleFactor/);
    expect(() => contextSettings(settings, { viewport: { width: 0, height: 800 } })).toThrow(/viewport/);
    expect(() => contextSettings(settings, { timezoneId: 'unknown' })).toThrow(/timezoneId/);
    const invalid = expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('web launch overrides') });
    expect(() => contextSettings(settings, { locale: '!!' })).toThrow(invalid);
    // @ts-expect-error engine settings cannot be changed on a single context
    expect(() => contextSettings(settings, { browser: 'chromium' })).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('"browser"') }),
    );
  });
});

describe('app.headers', () => {
  it('rejects a header name outside the token grammar as INVALID_CONFIG', () => {
    for (const name of ['x bypass', 'x:bypass', '', 'x\nbypass']) {
      expect(() => web({ app: { url: 'https://app.example', headers: { [name]: 'v' } } })).toThrowError(/invalid header name/);
    }
  });

  it('rejects a value that is not a string or carries a control character, tab excepted', () => {
    expect(() => web({ app: { url: 'https://app.example', headers: { 'x-a': 1 as unknown as string } } })).toThrowError(/must be a string/);
    expect(() => web({ app: { url: 'https://app.example', headers: { 'x-a': 'v\r\nx-b: injected' } } })).toThrowError(/control character/);
    expect(() => web({ app: { url: 'https://app.example', headers: { 'x-a': 'token\u0000suffix' } } })).toThrowError(/control character/);
    expect(() => web({ app: { url: 'https://app.example', headers: { 'x-a': '\u007f' } } })).toThrowError(/control character/);
    expect(() => web({ app: { url: 'https://app.example', headers: { 'x-a': 'a\tb' } } })).not.toThrow();
  });

  it('rejects a header the browser sets on each request, whatever its case', () => {
    for (const name of ['Cookie', 'referer', 'Sec-Fetch-Site', 'Proxy-Authorization']) {
      expect(() => web({ app: { url: 'https://app.example', headers: { [name]: 'v' } } })).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining(`"${name}"`) }),
      );
    }
    expect(() => web({ app: { url: 'https://app.example', headers: { 'Sec-GPC': '1', 'Accept-Encoding': 'identity' } } })).not.toThrow();
  });

  it('rejects headers that are not a plain object, null included', () => {
    for (const headers of [['x-a'], null, 'x-a: v', 3]) {
      expect(() => web({ app: { url: 'https://app.example', headers: headers as unknown as Record<string, string> } })).toThrowError(
        /must be an object/,
      );
    }
  });
});

describe('app.credentialOrigins', () => {
  const headers = { 'x-preview': 'token' };

  it('accepts exact http and https origins beside headers or the app\'s basicAuth, a trailing slash included', () => {
    const url = 'http://127.0.0.1:3000';
    expect(() => web({ app: { url, headers, credentialOrigins: ['https://api.example.com', 'http://127.0.0.1:4000/'] } })).not.toThrow();
    expect(() => web({ app: { url, basicAuth: { username: 'ada', password: 'passphrase' }, credentialOrigins: ['https://api.example.com'] } })).not.toThrow();
  });

  it('rejects an entry that is not an origin, naming it', () => {
    const cases: [unknown, RegExp][] = [
      ['https://api.example.com/v1', /\[0\] must be an origin.*got "https:\/\/api\.example\.com\/v1"/],
      ['https://api.example.com?x=1', /\[0\] must be an origin/],
      ['https://api.example.com#top', /\[0\] must be an origin/],
      ['https://user:pass@api.example.com', /\[0\] must be an origin/],
      ['ftp://api.example.com', /\[0\] must be an origin/],
      ['api.example.com', /\[0\] must be an origin/],
      [3, /\[0\] must be an origin.*got number/],
      ['https://*.vercel.app', /\[0\] must be an exact origin.*wildcard/],
      ['http://*:3000', /\[0\] must be an exact origin.*wildcard/],
      ['http://127.0.0.1:0', /\[0\] must name the port.*port 0/],
    ];
    for (const [origin, message] of cases) {
      expect(() => web({ app: { url: 'https://app.example', headers, credentialOrigins: [origin as string] } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(message) }));
    }
    expect(() => web({ app: { url: 'https://app.example', headers, credentialOrigins: 'https://api.example.com' as unknown as string[] } })).toThrowError(/must be an array of origins/);
  });

  it('rejects credentialOrigins without headers or the app\'s basicAuth to send', () => {
    expect(() => web({ app: { url: 'http://127.0.0.1:3000', credentialOrigins: ['https://api.example.com'] } })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'app.credentialOrigins requires app.headers or app.basicAuth: it lists more origins that receive them' }),
    );
  });
});

describe('web({ basicAuth })', () => {
  it('points at the app field it moved to', () => {
    expect(() => web({ basicAuth: { username: 'ada', password: 'x' } } as unknown as WebOptions)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/use web\(\{ app: \{ url, basicAuth/) }),
    );
  });
});

describe('web({ headers, credentialOrigins })', () => {
  it.each(['headers', 'credentialOrigins'])('points %s at the app field it moved to', (key) => {
    expect(() => web({ app: { url: 'https://app.example' }, [key]: {} } as unknown as WebOptions)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: `web({ ${key} }) belongs on the app: web({ app: { url, ${key} } })` }),
    );
  });
});

describe('web({ testIdAttribute })', () => {
  it('rejects anything that is not an attribute name as INVALID_CONFIG', () => {
    for (const attribute of ['', 'data qa', 'data="qa"']) {
      expect(() => web({ app: { url: 'https://app.example' }, testIdAttribute: attribute })).toThrowError(
        /testIdAttribute.*must be an attribute name/,
      );
    }
  });
});

describe('web({ touchscreen })', () => {
  it('rejects a value that is not a boolean as INVALID_CONFIG', () => {
    // @ts-expect-error: a config written in JavaScript can pass a string, which the engine refuses at load.
    expect(() => web({ app: { url: 'https://app.example' }, touchscreen: 'yes' })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ touchscreen }) must be a boolean, got a string' }),
    );
  });

  it.each<'firefox' | 'webkit'>(['firefox', 'webkit'])('refuses touchscreen: true on %s, which has no touch input over CDP', (browser) => {
    expect(() => web({ app: { url: 'https://app.example' }, browser, touchscreen: true })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining("Use browser: 'chromium'") }));
    expect(() => web({ app: { url: 'https://app.example' }, browser, touchscreen: false })).not.toThrow();
  });

  it('includes touchscreen in replayProfile only when enabled', () => {
    expect(web({ app: { url: 'https://app.example' } }).replayProfile?.(undefined)).toBeUndefined();
    expect(web({ app: { url: 'https://app.example' }, touchscreen: false }).replayProfile?.(undefined)).toBeUndefined();
    expect(web({ app: { url: 'https://app.example' }, touchscreen: true }).replayProfile?.(undefined)).toMatchObject({
      browser: 'chromium',
      touchscreen: true,
    });
  });
});

describe('web({ userAgent })', () => {
  it('rejects an empty or non-string value and a control character', () => {
    expect(() => web({ app: { url: 'https://app.example' }, userAgent: '' })).toThrowError(/non-empty string/);
    expect(() => web({ app: { url: 'https://app.example' }, userAgent: 3 as unknown as string })).toThrowError(/non-empty string/);
    expect(() => web({ app: { url: 'https://app.example' }, userAgent: 'a\r\nx-injected: 1' })).toThrowError(/control character/);
  });

  it('rejects a user-agent header beside it, which would override it on the app site only', () => {
    expect(() => web({ app: { url: 'https://app.example', headers: { 'User-Agent': 'other' } }, userAgent: 'e2e-probe' })).toThrowError(/conflict/);
    expect(() => web({ app: { url: 'https://app.example', headers: { 'x-preview': 'token' } }, userAgent: 'e2e-probe' })).not.toThrow();
  });
});

describe('web({ locale, timezoneId })', () => {
  it('accepts a time zone alias', () => {
    expect(() => web({ app: { url: 'https://app.example' }, timezoneId: 'US/Eastern' })).not.toThrow();
  });

  it('rejects a value that is no language tag or time zone', () => {
    for (const locale of ['', 'de_DE', 'und']) {
      expect(() => web({ app: { url: 'https://app.example' }, locale })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/BCP 47/) }));
    }
    for (const timezoneId of ['', 'Mars/Olympus_Mons', '+01:00']) {
      expect(() => web({ app: { url: 'https://app.example' }, timezoneId })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/IANA time zone/) }));
    }
  });

  it('refuses timezoneId on WebKit in the config and in launch() overrides', () => {
    const app = { url: 'https://app.example' };
    const refused = (message: string) => expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', category: 'configuration', message: expect.stringContaining(message) });
    expect(() => web({ app, browser: 'webkit', timezoneId: 'Europe/Berlin' })).toThrow(refused('web({ timezoneId }) is not supported on WebKit'));
    expect(() => web({ app, browser: 'webkit' }).validateOverrides?.({ timezoneId: 'Europe/Berlin' })).toThrow(refused('web launch overrides.timezoneId is not supported on WebKit'));
    expect(() => web({ app, browser: 'firefox', timezoneId: 'Europe/Berlin' })).not.toThrow();
  });

  it('rejects an accept-language header beside locale, which would override it on the app site only', () => {
    expect(() => web({ app: { url: 'https://app.example', headers: { 'Accept-Language': 'fr' } }, locale: 'de-DE' })).toThrowError(/conflict/);
    expect(() => web({ app: { url: 'https://app.example', headers: { 'x-preview': 'token' } }, locale: 'de-DE' })).not.toThrow();
  });
});

describe('web({ colorScheme, reducedMotion })', () => {
  it('accepts the emulated values on a persistent context', () => {
    const connect = { cdpEndpoint: () => 'ws://127.0.0.1:9222', reconnectEndpoint: () => 'ws://127.0.0.1:9222' };
    expect(() => web({ app: { url: 'https://app.example' }, connect, colorScheme: 'dark', reducedMotion: 'reduce' })).not.toThrow();
  });

  it('includes colorScheme and reducedMotion in replayProfile when set', () => {
    expect(web({ app: { url: 'https://app.example' }, colorScheme: 'dark' }).replayProfile?.(undefined)).toMatchObject({ colorScheme: 'dark' });
    expect(web({ app: { url: 'https://app.example' }, reducedMotion: 'reduce' }).replayProfile?.(undefined)).toMatchObject({ reducedMotion: 'reduce' });
    expect(web({ app: { url: 'https://app.example' }, colorScheme: 'no-preference', reducedMotion: 'no-preference' }).replayProfile?.(undefined)).toMatchObject({
      colorScheme: 'no-preference',
      reducedMotion: 'no-preference',
    });
  });

  it('rejects any other value as INVALID_CONFIG, listing the ones it takes', () => {
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message });
    expect(() => web({ colorScheme: 'Dark' } as unknown as WebOptions)).toThrow(
      refused('web({ colorScheme }) must be "light", "dark", or "no-preference", got "Dark"'),
    );
    expect(() => web({ reducedMotion: true } as unknown as WebOptions)).toThrow(
      refused('web({ reducedMotion }) must be "reduce" or "no-preference", got true'),
    );
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(() => web({ colorScheme: circular } as unknown as WebOptions)).toThrow(
      refused('web({ colorScheme }) must be "light", "dark", or "no-preference", got an object'),
    );
  });
});

describe('web({ initScripts })', () => {
  it('rejects anything else, naming the entry', () => {
    const refused = (message: RegExp) => expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(message) });
    const cases: [unknown, RegExp][] = [
      ['window.x = 1', /must be an array of scripts/],
      [[3], /\[0\] must be a string of source, a \{ path \}, or a function, got number/],
      [['ok', null], /\[1\] must be a string of source.*got null/],
      [[{ path: '' }], /\[0\] path must be a non-empty string/],
      [[{ content: 'x' }], /\[0\] takes only path, got content/],
      // oxlint-disable-next-line no-sparse-arrays -- the hole is the case
      [['ok', , 'ok'], /\[1\] must be a string of source.*got undefined/],
    ];
    for (const [initScripts, message] of cases) {
      expect(() => web({ app: { url: 'https://app.example' }, initScripts: initScripts as NonNullable<WebOptions['initScripts']> })).toThrow(refused(message));
    }
  });
});

describe('web({ screencast })', () => {
  it('rejects a fractional or empty size, a quality outside 0-100, and an unknown key as INVALID_CONFIG', () => {
    for (const screencast of [null, [], 'on', 1, new Date()]) {
      expect(() => web({ screencast } as unknown as Parameters<typeof web>[0])).toThrow(/must be a plain object/);
    }
    const invalid = [
      { size: { width: 1280.5, height: 720 } },
      { quality: 101 },
      { size: { width: 1280, height: 720, depth: 2 } },
    ];
    for (const screencast of invalid) {
      expect(() => web({ screencast } as unknown as Parameters<typeof web>[0])).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    }
    expect(() => web({ screencast: { mode: 'on' } } as unknown as Parameters<typeof web>[0])).toThrow(/which attempts record is the config's video/);
  });

  it('refuses the old video key, naming screencast', () => {
    expect(() => web({ video: {} } as unknown as Parameters<typeof web>[0])).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('web({ video }) was renamed web({ screencast })') }),
    );
  });
});

describe('web({ browser })', () => {
  it('rejects a name the engine does not launch, which would run chromium under it', () => {
    expect(() => web({ browser: 'Firefox' } as unknown as Parameters<typeof web>[0])).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ browser }) must be one of chromium, firefox, webkit, or a browser provider, got "Firefox"' }),
    );
  });

  it.each<'firefox' | 'webkit'>(['firefox', 'webkit'])('refuses the Chromium launch flag and a remote browser beside %s', (browser) => {
    const invalid = expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining(`"${browser}"`) });
    expect(() => web({ app: { url: 'https://app.example' }, browser, webMcp: true })).toThrow(invalid);
    expect(() => web({ app: { url: 'https://app.example' }, browser, connect: { cdpEndpoint: () => 'ws://127.0.0.1:9222' } })).toThrow(invalid);
  });

  it('keeps replays recorded on another browser apart from the ones of default chromium', () => {
    expect(web({ app: { url: 'https://app.example' }, browser: 'chromium' }).replayProfile?.(undefined)).toBeUndefined();
    expect(web({ app: { url: 'https://app.example' }, browser: 'webkit' }).replayProfile?.(undefined)).toMatchObject({ browser: 'webkit' });
  });

  it('rejects a value that is neither a name nor a provider, naming only its kind', () => {
    for (const [browser, kind] of [[null, 'null'], [5, 'a number'], [['chromium'], 'an array']] as const) {
      expect(() => web({ browser } as unknown as Parameters<typeof web>[0])).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(new RegExp(`got ${kind}$`)) }),
      );
    }
  });
});

describe('web({ viewport })', () => {
  it('rejects a viewport that is not a size of whole pixels, each side at least 1', () => {
    const invalid = [390, { width: 390 }, { width: 1.5, height: 10 }, { width: 100, height: 0 }];
    for (const viewport of invalid) {
      expect(() => web({ viewport } as unknown as Parameters<typeof web>[0])).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ viewport }) must be { width, height } in whole pixels, each at least 1' }),
      );
    }
  });

  it('names a key a size does not have', () => {
    expect(() => web({ viewport: { width: 390, height: 844, deviceScaleFactor: 2 } } as unknown as Parameters<typeof web>[0])).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ viewport }) has unknown key "deviceScaleFactor"; it is { width, height }' }),
    );
  });

  it('takes a size, and null for the browser window', () => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1, height: 1 }, null]) {
      expect(() => web({ app: { url: 'https://app.example' }, viewport })).not.toThrow();
    }
  });
});

describe('web({ deviceScaleFactor })', () => {
  it('rejects a factor that is not a number above 0', () => {
    for (const deviceScaleFactor of [0, Number.POSITIVE_INFINITY, '2']) {
      expect(() => web({ deviceScaleFactor } as unknown as Parameters<typeof web>[0])).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ deviceScaleFactor }) must be a number above 0' }),
      );
    }
  });

  it('needs a viewport size', () => {
    expect(() => web({ app: { url: 'https://app.example' }, viewport: null, deviceScaleFactor: 2 })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ deviceScaleFactor }) needs a viewport size; viewport: null leaves the window at its own scale' }),
    );
  });

  it('takes a whole or fractional factor, with the default viewport or a size', () => {
    expect(() => web({ app: { url: 'https://app.example' }, deviceScaleFactor: 2 })).not.toThrow();
    expect(() => web({ app: { url: 'https://app.example' }, deviceScaleFactor: 1.5, viewport: { width: 390, height: 844 } })).not.toThrow();
  });
});

describe('web() option keys', () => {
  const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message });

  it('rejects an option it does not know, naming the nearest driving option', () => {
    expect(() => web({ viewprt: { width: 1, height: 1 } } as unknown as Parameters<typeof web>[0])).toThrow(
      refused('web() has unknown key "viewprt"; did you mean "viewport"?'),
    );
    expect(() => web({ launchOptions: {} } as unknown as Parameters<typeof web>[0])).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^web\(\) has unknown key "launchOptions"; expected one of /) }),
    );
  });

  it('rejects an unknown key inside connect', () => {
    const cdpEndpoint = () => 'ws://127.0.0.1:9222';
    expect(() => web({ connect: { cdpEndpoint, reconectEndpoint: cdpEndpoint } } as unknown as Parameters<typeof web>[0])).toThrow(
      refused('web({ connect }) has unknown key "reconectEndpoint"; did you mean "reconnectEndpoint"?'),
    );
  });

  it('keeps the removed options their own messages', () => {
    expect(() => web({ allowedOrigins: [] } as unknown as Parameters<typeof web>[0])).toThrow(/allowedOrigins }\) is gone/);
  });
});

describe('credentialOrigins', () => {
  it('scopes credentials to the app\'s origin and the extras, normalized, and to nothing for an app with no origin', () => {
    const origins = credentialOrigins('http://127.0.0.1:3000', ['https://API.example.com:443/', 'http://127.0.0.1:3000']);
    expect([...origins]).toEqual(['http://127.0.0.1:3000', 'https://api.example.com']);
    const headers = { 'x-preview': 'token' };
    expect(configuredHeadersFor('https://api.example.com/v1', origins, headers)).toEqual(headers);
    expect(configuredHeadersFor('https://other.example.com', origins, headers)).toBeUndefined();
    expect(configuredHeadersFor('file:///tmp/site/index.html', credentialOrigins(undefined, undefined), headers)).toBeUndefined();
  });
});
