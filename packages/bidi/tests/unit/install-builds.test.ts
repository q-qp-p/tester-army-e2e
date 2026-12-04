import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildFor, buildName, cacheRoot, installDir, installedExecutableIn, type BuildName, type BuildRecord } from '../../src/install/builds.ts';
import { describeBrowser, ensureBrowser, installedExecutable, pinnedVersion } from '../../src/install/index.ts';

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-builds-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The build `buildFor` finds, failing the test when there is none. */
function found(browser: BuildName, platform: NodeJS.Platform, arch: string): BuildRecord {
  const lookup = buildFor(browser, platform, arch);
  if (!('build' in lookup)) throw new Error(lookup.unsupported);
  return lookup.build;
}

describe('pinned builds', () => {
  it('pins one version per browser', () => {
    expect(pinnedVersion('chromium')).toBe('158.0.8127.107');
    expect(pinnedVersion('firefox')).toBe('161.0.1');
  });

  it.each([
    ['darwin', 'arm64', 'mac-arm64', 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'],
    ['darwin', 'x64', 'mac-x64', 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'],
    ['linux', 'x64', 'linux64', 'chrome-linux64/chrome'],
    ['linux', 'arm64', 'linux-arm64', 'chrome-linux-arm64/chrome'],
    ['win32', 'x64', 'win64', 'chrome-win64/chrome.exe'],
  ] as const)('maps Chrome for Testing on %s-%s to %s', (platform, arch, label, executable) => {
    const build = found('chromium', platform, arch);
    expect(build.url).toBe(`https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/${label}/chrome-${label}.zip`);
    expect(build.archive).toBe('zip');
    expect(build.executable).toBe(executable);
    expect(build.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ['darwin', 'arm64', 'mac-arm64', 'chrome-headless-shell-mac-arm64/chrome-headless-shell'],
    ['darwin', 'x64', 'mac-x64', 'chrome-headless-shell-mac-x64/chrome-headless-shell'],
    ['linux', 'x64', 'linux64', 'chrome-headless-shell-linux64/chrome-headless-shell'],
    ['linux', 'arm64', 'linux-arm64', 'chrome-headless-shell-linux-arm64/chrome-headless-shell'],
    ['win32', 'x64', 'win64', 'chrome-headless-shell-win64/chrome-headless-shell.exe'],
  ] as const)('maps the Chrome for Testing headless shell on %s-%s to %s', (platform, arch, label, executable) => {
    const build = found('chromium-headless-shell', platform, arch);
    expect(build.url).toBe(`https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/${label}/chrome-headless-shell-${label}.zip`);
    expect(build.executable).toBe(executable);
    expect(build.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Its own directory in the cache, beside full Chrome's.
    expect(installDir('/cache', build)).not.toBe(installDir('/cache', found('chromium', platform, arch)));
  });

  it('runs Chromium headless on its headless shell and headed on full Chrome', () => {
    expect(buildName('chromium', false)).toBe('chromium-headless-shell');
    expect(buildName('chromium', true)).toBe('chromium');
    expect(buildName('firefox', false)).toBe('firefox');
    expect(buildName('firefox', true)).toBe('firefox');
  });

  it.each([
    ['darwin', 'arm64', 'https://archive.mozilla.org/pub/firefox/releases/161.0.1/mac/en-US/Firefox%20161.0.1.dmg', 'Firefox.app/Contents/MacOS/firefox'],
    ['darwin', 'x64', 'https://archive.mozilla.org/pub/firefox/releases/161.0.1/mac/en-US/Firefox%20161.0.1.dmg', 'Firefox.app/Contents/MacOS/firefox'],
    ['linux', 'x64', 'https://archive.mozilla.org/pub/firefox/releases/161.0.1/linux-x86_64/en-US/firefox-161.0.1.tar.xz', 'firefox/firefox'],
    ['linux', 'arm64', 'https://archive.mozilla.org/pub/firefox/releases/161.0.1/linux-aarch64/en-US/firefox-161.0.1.tar.xz', 'firefox/firefox'],
  ] as const)('maps Firefox on %s-%s', (platform, arch, url, executable) => {
    const build = found('firefox', platform, arch);
    expect(build.url).toBe(url);
    expect(build.executable).toBe(executable);
    expect(build.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses Windows Firefox, which ships as an installer only, and names executablePath', () => {
    const lookup = buildFor('firefox', 'win32', 'x64');
    expect(lookup).toEqual({ unsupported: expect.stringMatching(/installer only.*executablePath/) });
  });

  it('refuses a host with no pinned build', () => {
    expect(buildFor('chromium', 'win32', 'arm64')).toEqual({ unsupported: expect.stringContaining('no pinned build for win32-arm64') });
    expect(buildFor('firefox', 'freebsd', 'x64')).toEqual({ unsupported: expect.stringContaining('set executablePath') });
  });
});

describe('cache root', () => {
  const mac = { platform: 'darwin', homedir: '/Users/me', cwd: '/work' } as const;
  const linux = { platform: 'linux', homedir: '/home/me', cwd: '/work' } as const;
  const windows = { platform: 'win32', homedir: 'C:\\Users\\me', cwd: 'C:\\work' } as const;

  it('takes E2E_BIDI_BROWSERS_PATH, relative to the working directory', () => {
    expect(cacheRoot({ E2E_BIDI_BROWSERS_PATH: '/opt/browsers' }, linux)).toBe('/opt/browsers');
    expect(cacheRoot({ E2E_BIDI_BROWSERS_PATH: '.browsers' }, mac)).toBe('/work/.browsers');
    expect(cacheRoot({ E2E_BIDI_BROWSERS_PATH: 'browsers' }, windows)).toBe('C:\\work\\browsers');
  });

  it('uses the platform cache directory otherwise', () => {
    expect(cacheRoot({}, mac)).toBe('/Users/me/Library/Caches/e2e-bidi');
    expect(cacheRoot({ LOCALAPPDATA: 'D:\\Local' }, windows)).toBe('D:\\Local\\e2e-bidi');
    expect(cacheRoot({}, windows)).toBe('C:\\Users\\me\\AppData\\Local\\e2e-bidi');
    expect(cacheRoot({ XDG_CACHE_HOME: '/xdg' }, linux)).toBe('/xdg/e2e-bidi');
    expect(cacheRoot({}, linux)).toBe('/home/me/.cache/e2e-bidi');
    expect(cacheRoot({ XDG_CACHE_HOME: 'relative' }, linux)).toBe('/home/me/.cache/e2e-bidi');
  });
});

describe('installed builds', () => {
  const build = found('chromium', 'linux', 'x64');

  /** Writes the build's executable under `cache`, and the marker when given. */
  function plant(cache: string, marker?: string): string {
    const dir = installDir(cache, build);
    const executable = path.join(dir, ...build.executable.split('/'));
    mkdirSync(path.dirname(executable), { recursive: true });
    writeFileSync(executable, '');
    if (marker !== undefined) writeFileSync(path.join(dir, '.complete'), marker);
    return executable;
  }

  it('counts a build as installed only once its marker names the pinned hash', () => {
    const cache = path.join(root, 'marker');
    const executable = plant(cache);
    expect(installedExecutableIn(cache, build)).toBeUndefined();
    writeFileSync(path.join(installDir(cache, build), '.complete'), '0'.repeat(64));
    expect(installedExecutableIn(cache, build)).toBeUndefined();
    writeFileSync(path.join(installDir(cache, build), '.complete'), `${build.sha256}\n`);
    expect(installedExecutableIn(cache, build)).toBe(executable);
    rmSync(executable);
    expect(installedExecutableIn(cache, build)).toBeUndefined();
  });

  const host = buildFor('chromium', process.platform, process.arch);
  describe.runIf('build' in host)('on this host', () => {
    const hostChrome = 'build' in host ? host.build : build;

    it('reports a missing build to doctor as a warning, and an installed one as a pass, without downloading', async () => {
      const cache = path.join(root, 'doctor');
      const env = { E2E_BIDI_BROWSERS_PATH: cache };
      expect(installedExecutable('chromium', true, env)).toBeUndefined();
      expect(describeBrowser('chromium', true, env)).toEqual({ status: 'warn', message: expect.stringContaining('the first run downloads it') });
      const dir = installDir(cache, hostChrome);
      const executable = path.join(dir, ...hostChrome.executable.split('/'));
      mkdirSync(path.dirname(executable), { recursive: true });
      writeFileSync(executable, '');
      writeFileSync(path.join(dir, '.complete'), hostChrome.sha256);
      expect(installedExecutable('chromium', true, env)).toBe(executable);
      expect(describeBrowser('chromium', true, env)).toEqual({ status: 'pass', message: expect.stringContaining(executable) });
      // A headless run takes the headless shell, which full Chrome's install does not provide.
      expect(installedExecutable('chromium', false, env)).toBeUndefined();
      expect(describeBrowser('chromium', false, env)).toEqual({ status: 'warn', message: expect.stringContaining('headless shell') });
      const log: string[] = [];
      await expect(ensureBrowser('chromium', true, { env, log: (line) => log.push(line), signal: new AbortController().signal })).resolves.toBe(executable);
      expect(log).toEqual([]);
    });
  });
});

describe('an unsupported host', () => {
  it('fails doctor and refuses to install with INVALID_CONFIG', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'freebsd', configurable: true });
    try {
      const env = { E2E_BIDI_BROWSERS_PATH: path.join(root, 'unsupported') };
      expect(describeBrowser('firefox', false, env)).toEqual({ status: 'fail', message: expect.stringContaining('no pinned build for freebsd') });
      expect(installedExecutable('firefox', false, env)).toBeUndefined();
      await expect(ensureBrowser('firefox', false, { env, log: () => undefined, signal: new AbortController().signal })).rejects.toMatchObject({
        category: 'configuration',
        code: 'INVALID_CONFIG',
      });
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
    }
  });
});
