import { describe, expect, it } from 'vitest';
import { cookieMatchesUrl, resolveCookieUrls, sameSiteOf } from '../../src/cookies.ts';

const resolveUrl = (url: string): string => new URL(url, 'http://localhost:3000/').href;

describe('resolveCookieUrls', () => {
  it('refuses a hole in a sparse array like any other non-string', () => {
    const sparse: string[] = [];
    sparse[1] = 'http://localhost:3000/';
    expect(() => resolveCookieUrls(sparse, resolveUrl)).toThrow(/takes a URL or an array of URLs, got undefined/);
  });

  it('resolves each URL of an array', () => {
    expect(resolveCookieUrls(['/a', 'http://localhost:3000/b'], resolveUrl)).toEqual(['http://localhost:3000/a', 'http://localhost:3000/b']);
  });
});

describe('cookieMatchesUrl', () => {
  it('sends a secure cookie to https and to a loopback host only', () => {
    const secure = (domain: string) => ({ domain, path: '/', secure: true });
    expect(cookieMatchesUrl(secure('[::1]'), 'http://[::1]:3000/')).toBe(true);
    expect(cookieMatchesUrl(secure('localhost'), 'http://localhost:3000/')).toBe(true);
    expect(cookieMatchesUrl(secure('127.0.0.1'), 'http://127.0.0.1:3000/')).toBe(true);
    expect(cookieMatchesUrl(secure('example.com'), 'http://example.com/')).toBe(false);
    expect(cookieMatchesUrl(secure('example.com'), 'https://example.com/')).toBe(true);
  });
});

describe('sameSiteOf', () => {
  it('names what the cookie set', () => {
    expect(sameSiteOf('strict', 'firefox')).toEqual({ sameSite: 'Strict' });
    expect(sameSiteOf('lax', 'firefox')).toEqual({ sameSite: 'Lax' });
    expect(sameSiteOf('none', 'chromium')).toEqual({ sameSite: 'None' });
  });

  it('reads a cookie set with no SameSite as Lax on Chromium, which treats it so', () => {
    expect(sameSiteOf('default', 'chromium')).toEqual({ sameSite: 'Lax' });
  });

  it('leaves SameSite out on Firefox, which would refuse None on a cookie that is not secure', () => {
    expect(sameSiteOf('default', 'firefox')).toEqual({});
    expect(sameSiteOf(undefined, 'firefox')).toEqual({});
  });
});
