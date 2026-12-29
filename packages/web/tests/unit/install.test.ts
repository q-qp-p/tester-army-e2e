import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { launch } from '@e2e-dev/core';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { web } from '../../src/engine.ts';
import { browserCheck, ensureBrowsersInstalled, installBrowsers, installedExecutable, browserLibraryGaps } from '../../src/install.ts';
import { onHost } from '../helpers/host.ts';
import { browserArchive, zipOf } from '../helpers/zip.ts';

const PINNED = createRequire(import.meta.url)('../../browsers.json') as { chromium: { version: string }; firefox: Record<string, object> };
const VERSION = PINNED.chromium.version;
const HOST = `${process.platform}-${process.arch}`;
const FULL = `chromium-${VERSION}`;
const SHELL = `chromium-headless-shell-${VERSION}`;
const SHELL_FILE = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';

let cache: string;
let env: NodeJS.ProcessEnv;
let logs: string[];

beforeEach(() => {
  cache = mkdtempSync(path.join(tmpdir(), 'e2e-browsers-'));
  env = { E2E_BROWSERS_PATH: cache };
  logs = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(cache, { recursive: true, force: true });
});

const context = (headed = false, signal?: AbortSignal) => ({ log: (line: string) => void logs.push(line), env, headed, signal });

function serve(answer: (url: URL, init: RequestInit | undefined, attempt: number) => Response | Promise<Response>) {
  const download = vi.fn(async (url: string, init?: RequestInit) => answer(new URL(url), init, download.mock.calls.length));
  vi.stubGlobal('fetch', download);
  return download;
}

function archiveFor(url: URL): Response {
  const archive = browserArchive(path.posix.basename(url.pathname, '.zip'));
  return new Response(new Uint8Array(archive), { headers: { 'content-length': String(archive.length) } });
}

const retryAtOnce = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 1_000 });

describe('browserCheck', () => {
  it('passes an installed browser and warns of a first-run download, without looking for its libraries', async () => {
    const libraryGaps = vi.fn(() => ({ missing: ['libnss3.so'], outdated: [] }));
    expect(await browserCheck('chromium', {}, false, { sandbox: false }, () => true, () => ({ missing: [], outdated: [] }))).toEqual([{ id: 'browser', status: 'pass', message: 'chromium is installed' }]);
    expect(await browserCheck('chromium', {}, false, { sandbox: false }, () => false, libraryGaps)).toEqual([
      { id: 'browser', status: 'warn', message: 'chromium is not installed; the first run downloads it, or run "npx @e2e-dev/web install chromium" now' },
    ]);
    expect(libraryGaps).not.toHaveBeenCalled();
  });

  it('fails an installed browser whose system libraries do not resolve, with the install that adds them', async () => {
    expect(await browserCheck('chromium', {}, false, { sandbox: false }, () => true, () => ({ missing: ['libnss3.so', 'libgbm.so.1'], outdated: [] }))).toEqual([
      {
        id: 'browser',
        status: 'fail',
        message:
          'chromium cannot launch: 2 system libraries are missing (libnss3.so, libgbm.so.1); run "npx @e2e-dev/web install chromium --with-deps" (pnpm: "pnpm exec e2e-web install chromium --with-deps")',
      },
    ]);
  });

  it.skipIf(process.platform === 'win32')('fails a headed check on Linux without a display server', async () => {
    onHost('linux', 1000);
    const check = (display: NodeJS.ProcessEnv) => browserCheck('chromium', display, true, { sandbox: false }, () => true, () => ({ missing: [], outdated: [] }));
    const noDisplay = [{ id: 'browser', status: 'fail', message: 'headed chromium needs a display server on Linux, but DISPLAY and WAYLAND_DISPLAY are unset; run headless or under xvfb-run' }];
    expect(await check({ DISPLAY: '' })).toEqual(noDisplay);
    expect(await check({ WAYLAND_DISPLAY: 'wayland-0' })).toEqual([{ id: 'browser', status: 'pass', message: 'chromium is installed' }]);
    const socket = path.join(cache, 'wayland-0');
    writeFileSync(socket, '');
    expect(await check({ XDG_RUNTIME_DIR: cache })).toEqual(noDisplay);
    rmSync(socket);
    const server = createServer().listen(socket);
    onTestFinished(() => void server.close());
    await once(server, 'listening');
    expect(await check({ XDG_RUNTIME_DIR: cache })).toEqual([{ id: 'browser', status: 'pass', message: 'chromium is installed' }]);
  });

  it.skipIf(process.platform === 'win32')('fails a Linux Chromium whose sandbox cannot start, only when the sandbox is on', async () => {
    const fatal = '#!/bin/sh\necho "[1:1:FATAL:zygote_host_impl_linux.cc(145)] No usable sandbox!" >&2\nexit 133\n';
    serve((url) => new Response(new Uint8Array(browserArchive(path.posix.basename(url.pathname, '.zip'), fatal))));
    await installBrowsers(['chromium'], context());
    onHost('linux', 1000);
    const noGaps = () => ({ missing: [], outdated: [] });
    expect(await browserCheck('chromium', env, false, { sandbox: true }, undefined, noGaps)).toEqual([
      { id: 'browser', status: 'fail', message: expect.stringContaining('Pass web({ chromiumSandbox: false })') },
    ]);
    expect(await browserCheck('chromium', env, false, { sandbox: false }, undefined, noGaps)).toEqual([{ id: 'browser', status: 'pass', message: 'chromium is installed' }]);
  });

  it.skipIf(process.platform === 'win32')('stops the Chromium sandbox probe when doctor is interrupted', async () => {
    const started = path.join(cache, 'probe-started');
    serve((url) => new Response(new Uint8Array(browserArchive(path.posix.basename(url.pathname, '.zip'), `#!/bin/sh\ntouch "${started}"\nexec sleep 30\n`))));
    await installBrowsers(['chromium'], context());
    onHost('linux', 1000);
    const controller = new AbortController();
    let settled = false;
    void browserCheck('chromium', env, false, { sandbox: true, signal: controller.signal }, undefined, () => ({ missing: [], outdated: [] })).then(() => { settled = true; });
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000 });
    controller.abort();
    await expect.poll(() => settled, { timeout: 5_000 }).toBe(true);
  });
});

describe('installBrowsers', () => {
  it('downloads the pinned build and publishes only the finished browser', async () => {
    const download = serve((url) => archiveFor(url));

    await installBrowsers(['chromium'], context());

    expect(download).toHaveBeenCalledOnce();
    expect(download.mock.calls[0]![0]).toMatch(new RegExp(`^https://storage\\.googleapis\\.com/chrome-for-testing-public/${VERSION.replaceAll('.', '\\.')}/([\\w-]+)/chrome-headless-shell-\\1\\.zip$`));
    expect(readdirSync(cache)).toEqual([SHELL]);
    const executable = await installedExecutable('chromium', env, false);
    expect(executable).toMatch(new RegExp(`${SHELL_FILE.replace('.', '\\.')}$`));
    const mode = process.platform === 'win32' ? 0o111 : statSync(String(executable)).mode;
    expect(mode & 0o111).toBe(0o111);
    expect(await installedExecutable('chromium', env, true)).toBe(false);
  });

  it('downloads a build once for installs that run together', async () => {
    const download = serve((url) => archiveFor(url));
    await Promise.all([installBrowsers(['chromium'], context()), installBrowsers(['chromium'], context())]);
    expect(download).toHaveBeenCalledOnce();
  });

  it('replaces a build an earlier install left without its marker, past the lock of a process that died', async () => {
    mkdirSync(path.join(cache, FULL, 'leftover'), { recursive: true });
    const lock = path.join(cache, `.${FULL}.lock`);
    writeFileSync(lock, '');
    const anHourAgo = Date.now() / 1_000 - 60 * 60;
    utimesSync(lock, anHourAgo, anHourAgo);
    serve((url) => archiveFor(url));

    await installBrowsers(['chromium'], context(true));

    expect(await installedExecutable('chromium', env, true)).not.toBe(false);
    expect(existsSync(path.join(cache, FULL, 'leftover'))).toBe(false);
    expect(readdirSync(cache)).toEqual([FULL]);
  });

  describe('while another process publishes the same build', () => {
    const lock = () => path.join(cache, `.${SHELL}.lock`);
    const staged = () => vi.waitFor(() => {
      const staging = readdirSync(cache).find((name) => name.startsWith(`.${SHELL}-`));
      expect(existsSync(path.join(cache, String(staging), 'browser', 'INSTALLATION_COMPLETE'))).toBe(true);
    }, 10_000);

    beforeEach(() => {
      mkdirSync(path.join(cache, SHELL));
      writeFileSync(path.join(cache, SHELL, 'publisher'), 'other');
      writeFileSync(lock(), '');
    });

    it('keeps the build the other one published', async () => {
      let root = '';
      serve((url) => {
        root = path.posix.basename(url.pathname, '.zip');
        return archiveFor(url);
      });
      const install = installBrowsers(['chromium'], context());
      await staged();
      mkdirSync(path.join(cache, SHELL, root));
      writeFileSync(path.join(cache, SHELL, root, SHELL_FILE), 'binary');
      writeFileSync(path.join(cache, SHELL, 'INSTALLATION_COMPLETE'), '');
      rmSync(lock());
      await install;

      expect(existsSync(path.join(cache, SHELL, 'publisher'))).toBe(true);
      expect(readdirSync(cache)).toEqual([SHELL]);
    });

    it('stops waiting when the run is cancelled', async () => {
      const cancel = new AbortController();
      serve((url) => archiveFor(url));
      const install = installBrowsers(['chromium'], context(false, cancel.signal));
      const outcome = expect(install).rejects.toMatchObject({ code: 'CANCELLED' });
      await staged();
      cancel.abort();
      await outcome;

      expect(readdirSync(cache).toSorted()).toEqual([path.basename(lock()), SHELL].toSorted());
    });
  });

  it('removes the staging directory of an install that died a day ago, not of one still running', async () => {
    const stale = path.join(cache, `.${SHELL}-1-stale`);
    const running = path.join(cache, `.${SHELL}-2-running`);
    for (const directory of [stale, running]) mkdirSync(directory);
    const twoDaysAgo = Date.now() / 1_000 - 2 * 24 * 60 * 60;
    utimesSync(stale, twoDaysAgo, twoDaysAgo);
    serve((url) => archiveFor(url));

    await installBrowsers(['chromium'], context());

    expect(readdirSync(cache).toSorted()).toEqual([path.basename(running), SHELL].toSorted());
  });

  it('tries again after a server error, a lost connection, and a download cut short', async () => {
    retryAtOnce();
    const download = serve((url, _init, attempt) => {
      if (attempt === 1) return new Response(null, { status: 503 });
      if (attempt === 2) return new Response('PK', { headers: { 'content-length': '100' } });
      return archiveFor(url);
    });

    await installBrowsers(['chromium'], context());

    expect(download).toHaveBeenCalledTimes(3);
    expect(logs).toEqual(expect.arrayContaining([expect.stringContaining('failed (HTTP 503)'), expect.stringContaining('failed (the download ended after 2 of 100 bytes)')]));
    expect(await installedExecutable('chromium', env, false)).not.toBe(false);
  });

  it('installs a download the mirror compressed, whose content-length counts the compressed bytes', async () => {
    const download = serve((url) => {
      const archive = browserArchive(path.posix.basename(url.pathname, '.zip'));
      return new Response(new Uint8Array(archive), { headers: { 'content-encoding': 'gzip', 'content-length': String(gzipSync(archive).length) } });
    });

    await installBrowsers(['chromium'], context());

    expect(download).toHaveBeenCalledTimes(1);
    expect(await installedExecutable('chromium', env, false)).not.toBe(false);
  });

  it('gives up after three failed connections with the cause, the manual command, and the proxy setting it misses', async () => {
    retryAtOnce();
    env['HTTPS_PROXY'] = 'http://proxy.test:8080';
    const download = serve(() => { throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND') }); });

    const failure = await installBrowsers(['chromium'], context()).catch((cause: unknown) => cause);

    expect(download).toHaveBeenCalledTimes(3);
    expect(failure).toMatchObject({ code: 'BROWSER_INSTALL_FAILED' });
    const { message } = failure as Error;
    expect(message).toContain('fetch failed (getaddrinfo ENOTFOUND)');
    expect(message).toContain('set NODE_USE_ENV_PROXY=1 to download through HTTPS_PROXY');
    expect(message).toContain('run "npx @e2e-dev/web install chromium"');
    expect(message).toContain('verify with "e2e doctor"');
    expect(readdirSync(cache)).toEqual([]);
  });

  it.each([
    ['TLS inspection', Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }), 'NODE_USE_SYSTEM_CA=1'],
    ['expired TLS certificate', Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }), 'check your system clock'],
    ['disk full', Object.assign(new Error('no space left'), { code: 'ENOSPC' }), 'E2E_BROWSERS_PATH'],
    ['locked cache', Object.assign(new Error('operation not permitted'), { code: 'EPERM' }), 'check write permissions'],
    ['network error without proxy', new Error('getaddrinfo ENOTFOUND'), 'E2E_DOWNLOAD_HOST'],
  ])('adds a targeted fix for %s failures', async (_label, cause, expected) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let onAttempt: (() => void) | undefined;
    const nextAttempt = () => new Promise<void>((resolve) => { onAttempt = resolve; });
    serve(() => {
      onAttempt?.();
      throw new TypeError('fetch failed', { cause });
    });
    const first = nextAttempt();
    const result = installBrowsers(['chromium'], context()).catch((error: unknown) => error);
    await first;
    const second = nextAttempt();
    await vi.advanceTimersByTimeAsync(1_000);
    await second;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toMatchObject({
      code: 'BROWSER_INSTALL_FAILED',
      message: expect.stringContaining(expected),
    });
  });

  it.each([
    ['https://mirror.corp.example', 'https://mirror.corp.example'],
    ['http://mirror.corp.example:8080/e2e//', 'http://mirror.corp.example:8080/e2e'],
  ])('downloads from the mirror E2E_DOWNLOAD_HOST=%s names, at the same path', async (configured, base) => {
    env['E2E_DOWNLOAD_HOST'] = configured;
    const download = serve((url) => archiveFor(url));
    await installBrowsers(['chromium'], context());
    expect(download.mock.calls[0]![0]).toMatch(new RegExp(`^${base.replaceAll('.', '\\.')}/chrome-for-testing-public/${VERSION.replaceAll('.', '\\.')}/([\\w-]+)/chrome-headless-shell-\\1\\.zip$`));
  });

  it.each(['mirror.corp.example', 'ftp://mirror.corp.example', 'https://user:hunter2@mirror.corp.example', 'https://mirror.corp.example/?token=hunter2'])('refuses E2E_DOWNLOAD_HOST=%s in the install and in doctor before any download, without echoing it', async (configured) => {
    env['E2E_DOWNLOAD_HOST'] = configured;
    const download = serve((url) => archiveFor(url));
    const message = expect.stringMatching(/^E2E_DOWNLOAD_HOST must be an http(?!.*hunter2)/);
    await expect(installBrowsers(['chromium'], context())).rejects.toMatchObject({ code: 'INVALID_CONFIG', category: 'configuration', message });
    expect(await browserCheck('chromium', env, false, { sandbox: false })).toEqual([{ id: 'browser', status: 'fail', message }]);
    expect(download).not.toHaveBeenCalled();
  });

  it('does not try again when the server refuses the download', async () => {
    const download = serve(() => new Response(null, { status: 404 }));
    await expect(installBrowsers(['chromium'], context())).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED', message: expect.stringContaining('HTTP 404') });
    expect(download).toHaveBeenCalledOnce();
  });

  it('publishes nothing from an archive without the browser', async () => {
    serve(() => new Response(new Uint8Array(zipOf([{ name: 'README', data: 'no browser' }]))));
    await expect(installBrowsers(['chromium'], context())).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED', message: expect.stringContaining('does not hold the browser executable') });
    expect(readdirSync(cache)).toEqual([]);
  });

  it('stops when the run is cancelled mid-download and leaves nothing behind', async () => {
    const cancel = new AbortController();
    const download = serve((_url, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
        },
        pull() { cancel.abort(); },
      }, { highWaterMark: 0 });
      return new Response(body, { headers: { 'content-length': '100' } });
    });

    await expect(installBrowsers(['chromium'], context(false, cancel.signal))).rejects.toMatchObject({ code: 'CANCELLED', message: 'browser install cancelled' });

    expect(download).toHaveBeenCalledOnce();
    expect(readdirSync(cache)).toEqual([]);
  });
});

describe('installBrowsers with a pinned build', () => {
  const pinned = PINNED.firefox[HOST];
  let archive: Buffer;

  const pin = (sha256: string) => {
    PINNED.firefox[HOST] = { version: 'v9', url: 'https://downloads.test/firefox.tar.gz', sha256, executable: 'build/e2e-browser-cdp' };
    return serve(() => new Response(new Uint8Array(archive), { headers: { 'content-length': String(archive.length) } }));
  };

  beforeEach(() => {
    const source = mkdtempSync(path.join(tmpdir(), 'e2e-archive-'));
    mkdirSync(path.join(source, 'build'));
    writeFileSync(path.join(source, 'build', 'e2e-browser-cdp'), '#!/bin/sh\n', { mode: 0o755 });
    archive = execFileSync('tar', ['-czf', '-', '-C', source, 'build']);
    rmSync(source, { recursive: true });
  });

  afterEach(() => {
    if (pinned === undefined) delete PINNED.firefox[HOST];
    else PINNED.firefox[HOST] = pinned;
  });

  it('extracts the archive whose SHA-256 matches, as one build for headless and headed', async () => {
    const download = pin(createHash('sha256').update(archive).digest('hex'));

    await installBrowsers(['firefox'], context());

    expect(download.mock.calls.map(([url]) => url)).toEqual(['https://downloads.test/firefox.tar.gz']);
    expect(readdirSync(cache)).toEqual(['firefox-v9']);
    const executable = path.join(cache, 'firefox-v9', 'build', 'e2e-browser-cdp');
    expect(await installedExecutable('firefox', env, false)).toBe(executable);
    expect(await installedExecutable('firefox', env, true)).toBe(executable);
    const mode = process.platform === 'win32' ? 0o111 : statSync(executable).mode;
    expect(mode & 0o111).toBe(0o111);
  });

  it('downloads from the E2E_DOWNLOAD_HOST mirror and still checks the pinned SHA-256', async () => {
    env['E2E_DOWNLOAD_HOST'] = 'https://mirror.corp.example/e2e';
    const download = pin('0'.repeat(64));
    await expect(installBrowsers(['firefox'], context())).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED', message: expect.stringContaining(`expected ${'0'.repeat(64)}`) });
    expect(download.mock.calls.map(([url]) => url)).toEqual(['https://mirror.corp.example/e2e/firefox.tar.gz']);
  });

  it('publishes nothing from an archive whose SHA-256 differs', async () => {
    const download = pin('0'.repeat(64));
    await expect(installBrowsers(['firefox'], context())).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED', message: expect.stringContaining(`expected ${'0'.repeat(64)}`) });
    expect(download).toHaveBeenCalledOnce();
    expect(readdirSync(cache)).toEqual([]);
  });

  it('checks the SHA-256 of a pinned zip build before it extracts it', async () => {
    const zip = zipOf([{ name: 'build/e2e-cdp.exe', data: 'binary', deflate: true }]);
    const pinZip = (sha256: string) => {
      PINNED.firefox[HOST] = { version: 'v9', url: 'https://downloads.test/firefox.zip', sha256, executable: 'build/e2e-cdp.exe' };
    };
    serve(() => new Response(new Uint8Array(zip), { headers: { 'content-length': String(zip.length) } }));

    pinZip('0'.repeat(64));
    await expect(installBrowsers(['firefox'], context())).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED', message: expect.stringContaining(`expected ${'0'.repeat(64)}`) });
    expect(readdirSync(cache)).toEqual([]);

    pinZip(createHash('sha256').update(zip).digest('hex'));
    await installBrowsers(['firefox'], context());
    expect(await installedExecutable('firefox', env, false)).toBe(path.join(cache, 'firefox-v9', 'build', 'e2e-cdp.exe'));
  });

  it('names the supported platforms where no build is pinned, in the install and in doctor', async () => {
    const download = pin('');
    delete PINNED.firefox[HOST];
    vi.stubEnv('E2E_BROWSERS_PATH', cache);
    const platforms = Object.keys(PINNED.firefox).join(', ');
    const message = expect.stringContaining(`firefox has no build for ${HOST}; supported platforms are ${platforms}`);
    await expect(installBrowsers(['firefox'], context())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message });
    await expect(launch(web({ browser: 'firefox', app: { url: 'http://127.0.0.1' } }))).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', category: 'configuration', message });
    expect(await browserCheck('firefox', env, false, { sandbox: false })).toEqual([{ id: 'browser', status: 'fail', message }]);
    expect(download).not.toHaveBeenCalled();
  });

  it('checks the launcher and the Firefox binary behind the launcher script', async () => {
    pin('');
    const root = path.join(cache, 'firefox-v9', 'build');
    const gecko = path.join(root, 'build', 'engines', 'gecko');
    mkdirSync(gecko, { recursive: true });
    for (const file of [path.join(cache, 'firefox-v9', 'INSTALLATION_COMPLETE'), path.join(root, 'e2e-browser-cdp'), path.join(gecko, 'firefox'), path.join(gecko, 'libxul.so')]) writeFileSync(file, '');
    const listings: Record<string, string> = {
      [path.join(gecko, 'libxul.so')]: '\tlibgtk-3.so.0 => not found\n',
      [path.join(root, 'e2e-cdp')]: "./e2e-cdp: /lib/libc.so.6: version `GLIBC_2.39' not found (required by ./e2e-cdp)\n",
      '--version': 'ldd (Ubuntu GLIBC 2.35-0ubuntu3.19) 2.35\n',
    };
    expect(await browserLibraryGaps('firefox', env, false, { platform: 'linux', ldd: async (file) => listings[file] })).toEqual({
      missing: ['libgtk-3.so.0'],
      outdated: [{ library: 'glibc', needed: '2.39', present: '2.35' }],
    });
  });
});

describe('a launch this host cannot run', () => {
  it.each([
    ['headed firefox', 'firefox', true, process.platform, 501, 'headed mode is not supported on local firefox; run headless or use browser: "chromium"'],
    ['headed webkit', 'webkit', true, process.platform, 501, 'headed mode is not supported on local webkit; run headless or use browser: "chromium"'],
    ['webkit as root on Linux', 'webkit', false, 'linux', 0, 'Linux WebKit cannot run as root; run as an unprivileged user'],
  ] as const)('refuses %s in the run and in doctor, before any download', async (_case, browser, headed, platform, uid, message) => {
    onHost(platform, uid);
    vi.stubEnv('E2E_BROWSERS_PATH', cache);
    const download = serve(() => new Response(null, { status: 404 }));
    await expect(launch(web({ browser, app: { url: 'http://127.0.0.1' } }), { headed })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', category: 'configuration', message });
    expect(await browserCheck(browser, env, headed, { sandbox: false })).toEqual([{ id: 'browser', status: 'fail', message }]);
    expect(download).not.toHaveBeenCalled();
  });
});

describe('ensureBrowsersInstalled', () => {
  const ensure = async (headed: boolean) => {
    const install = vi.fn(async () => undefined);
    await ensureBrowsersInstalled(['chromium', 'chromium'], { ...context(headed), signal: new AbortController().signal, install });
    return install;
  };

  it('installs a missing browser once and says so', async () => {
    const install = await ensure(false);
    expect(install.mock.calls).toEqual([[['chromium'], expect.objectContaining({ env, headed: false })]]);
    expect(logs).toEqual(['Downloading missing Chromium (first run)...', 'Browser download complete.']);
  });

  it('runs headless on either build and headed on the full one alone', async () => {
    serve((url) => archiveFor(url));
    await installBrowsers(['chromium'], context(false));
    logs = [];
    expect(await ensure(false)).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
    expect(await ensure(true)).toHaveBeenCalledOnce();

    rmSync(path.join(cache, SHELL), { recursive: true });
    await installBrowsers(['chromium'], context(true));
    expect(await ensure(true)).not.toHaveBeenCalled();
    expect(await ensure(false)).not.toHaveBeenCalled();
  });

  it('counts a build without its marker or its executable as missing', async () => {
    serve((url) => archiveFor(url));
    await installBrowsers(['chromium'], context());
    const marker = path.join(cache, SHELL, 'INSTALLATION_COMPLETE');
    rmSync(marker);
    expect(await ensure(false)).toHaveBeenCalledOnce();
    writeFileSync(marker, '');
    expect(await ensure(false)).not.toHaveBeenCalled();
    rmSync(String(await installedExecutable('chromium', env, false)));
    expect(await ensure(false)).toHaveBeenCalledOnce();
  });

  it('resolves a relative E2E_BROWSERS_PATH against the project root, where the test workers run', async () => {
    serve((url) => archiveFor(url));
    vi.stubEnv('E2E_BROWSERS_PATH', 'browsers');
    const engine = web({ app: { url: 'http://127.0.0.1' } });
    const options = { projectRoot: cache, runId: 'run', targetName: 'web', demand: 1, headed: false, signal: new AbortController().signal, onEvent: () => {} };
    await engine.provision!(options);
    expect(readdirSync(path.join(cache, 'browsers'))).toEqual([SHELL]);
    expect(await engine.doctor!(options)).toEqual([{ id: 'browser', status: 'pass', message: 'chromium is installed' }]);
  });
});

describe('browserLibraryGaps', () => {
  it('checks the build the run launches, and none when nothing is installed', async () => {
    const asked: string[] = [];
    const missing = async (headed: boolean) => (await browserLibraryGaps('chromium', env, headed, {
      platform: 'linux',
      ldd: async (file) => {
        asked.push(file);
        return '\tlibnss3.so => not found\n';
      },
    })).missing;
    expect(await missing(false)).toEqual([]);
    expect(asked).toEqual([]);

    serve((url) => archiveFor(url));
    await installBrowsers(['chromium'], context(true));
    expect(await missing(false)).toEqual(['libnss3.so']);
    await installBrowsers(['chromium'], context(false));
    expect(await missing(false)).toEqual(['libnss3.so']);
    expect(await missing(true)).toEqual(['libnss3.so']);
    const full = await installedExecutable('chromium', env, true);
    expect(asked).toEqual([full, await installedExecutable('chromium', env, false), full]);
  });
});
