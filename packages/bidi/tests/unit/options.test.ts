import { describe, expect, it } from 'vitest';
import { resolveOptions, type BidiOptions } from '../../src/options.ts';

describe('resolveOptions', () => {
  it('applies the defaults', () => {
    expect(resolveOptions({})).toEqual({ browser: 'chromium', args: [], viewport: { width: 1280, height: 720 }, testIdAttribute: 'data-testid', settleMs: 100 });
  });

  it('keeps given values, and reads settle: false as no wait', () => {
    expect(resolveOptions({ browser: 'firefox', executablePath: '/opt/firefox', args: ['--lang=pl'], viewport: { width: 800, height: 600 }, settle: false, testIdAttribute: 'data-test' })).toEqual({
      browser: 'firefox',
      executablePath: '/opt/firefox',
      args: ['--lang=pl'],
      viewport: { width: 800, height: 600 },
      testIdAttribute: 'data-test',
      settleMs: 0,
    });
  });

  it('accepts undefined for every option, as read from the environment', () => {
    expect(resolveOptions({ browser: undefined, executablePath: undefined, args: undefined, viewport: undefined, testIdAttribute: undefined, settle: undefined })).toEqual(resolveOptions({}));
  });

  it.each(['browser', 'executablePath', 'args', 'viewport', 'testIdAttribute', 'settle'])('refuses %s: null rather than taking the default', (key) => {
    expect(() => resolveOptions({ [key]: null } as unknown as BidiOptions)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it.each(['-user-data-dir=/tmp/x', ' --user-data-dir=/tmp/x', '--USER-DATA-DIR=/tmp/x', '--profile', '-PROFILE', '-remote-debugging-port=9222', '--Remote-Debugging-Pipe', '-headless'])(
    'refuses the engine-owned argument %j in any spelling both browsers read',
    (argument) => {
      expect(() => resolveOptions({ args: [argument] })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    },
  );

  it('refuses a switch with the / prefix on Windows only, where Chromium reads one', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      for (const value of ['win32', 'linux'] as const) {
        Object.defineProperty(process, 'platform', { value, configurable: true });
        for (const argument of ['/user-data-dir=C:\\elsewhere', '/REMOTE-DEBUGGING-PORT=9222', '\u0085/headless']) {
          if (value === 'win32') expect(() => resolveOptions({ args: [argument] }), argument).toThrow(/must not set/);
          else expect(resolveOptions({ args: [argument] }).args, argument).toEqual([argument]);
        }
      }
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
    }
  });

  it.each([
    [{ browser: 'webkit' }, /'chromium' or 'firefox'/],
    [{ executablePath: ' ' }, /executablePath/],
    [{ args: ['--user-data-dir=/tmp/x'] }, /fresh profile/],
    [{ args: ['-profile'] }, /fresh profile/],
    [{ args: ['--remote-debugging-port=9222'] }, /opens the endpoint/],
    [{ args: ['--headless'] }, /--headed/],
    [{ viewport: { width: 0, height: 10 } }, /viewport/],
    [{ testIdAttribute: 'data test' }, /attribute name/],
    [{ settle: -1 }, /settle/],
    [{ unknownOption: true }, /unknownOption/],
  ])('refuses %j', (options, message) => {
    expect(() => resolveOptions(options as unknown as BidiOptions)).toThrow(message);
  });
});
