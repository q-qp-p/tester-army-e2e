import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, type InstallRequest } from '../../src/cli.ts';
import { installLinuxDependencies } from '../../src/linux-dependencies.ts';
import { onHost } from '../helpers/host.ts';

const PINNED = createRequire(import.meta.url)('../../browsers.json') as Record<'firefox' | 'webkit', Record<string, object>>;
const HOST = `${process.platform}-${process.arch}`;

async function run(args: readonly string[], exitCode = 0) {
  const requests: InstallRequest[] = [];
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    run: async (request) => {
      requests.push(request);
      return exitCode;
    },
  });
  return { code, requests, stdout, stderr };
}

describe('e2e-web', () => {
  it.each<[string[], InstallRequest]>([
    [['install'], { browsers: ['chromium'], withDeps: false, onlyShell: false }],
    [['install', 'chromium'], { browsers: ['chromium'], withDeps: false, onlyShell: false }],
    [['install', 'chromium', '--with-deps'], { browsers: ['chromium'], withDeps: true, onlyShell: false }],
    [['install', '--only-shell', 'webkit', '--with-deps', 'chromium', 'webkit'], { browsers: ['webkit', 'chromium'], withDeps: true, onlyShell: true }],
  ])('installs for %j', async (args, request) => {
    expect(await run(args)).toEqual({ code: 0, requests: [request], stdout: '', stderr: '' });
  });

  it("exits with the install's code", async () => {
    expect((await run(['install'], 143)).code).toBe(143);
  });

  it.each([[['--help']], [['help']], [['install', 'chromium', '-h']]])(
    'prints usage for %j without running anything',
    async (args) => {
      const result = await run(args);
      expect(result).toMatchObject({ code: 0, requests: [] });
      expect(result.stdout).toContain('Usage: npx @e2e-dev/web install [chromium|firefox|webkit ...] [--with-deps] [--only-shell]');
      expect(result.stdout).toContain('pnpm exec e2e-web install');
    },
  );

  it.each([
    [[], 'missing command'],
    [['show-report'], 'unknown command "show-report"'],
    [['install', '--force'], 'unknown option "--force"'],
    [['install', 'firefox', 'safari'], 'unknown browser "safari"; expected chromium, firefox, webkit'],
  ])('rejects %j with exit code 2', async (args, message) => {
    const result = await run(args);
    expect(result).toMatchObject({ code: 2, requests: [] });
    expect(result.stderr).toContain(message);
  });
});

describe.skipIf(process.platform === 'win32')('install --with-deps on Linux', () => {
  let bin: string;
  let logs: string[];

  const commands = (): string[] => (existsSync(path.join(bin, 'commands')) ? readFileSync(path.join(bin, 'commands'), 'utf8').trim().split('\n') : []);
  const command = (name: string, script: string) => writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

  const system = (packages: readonly string[]) => {
    command('sudo', `shift 2; echo "$@" >> '${bin}/commands'`);
    command('apt-get', 'exit 0');
    command('apt-cache', packages.map((name) => `echo 'Package: ${name}'`).join('\n'));
  };

  const install = async (...names: Parameters<typeof installLinuxDependencies>[0]) => {
    await installLinuxDependencies(names, (line) => void logs.push(line), new AbortController().signal);
    const [update, added, ...others] = commands();
    expect(others).toEqual([]);
    return { update, packages: added?.replace('apt-get install -y --no-install-recommends ', '').split(' ') };
  };

  beforeEach(() => {
    bin = mkdtempSync(path.join(tmpdir(), 'e2e-apt-'));
    logs = [];
    vi.stubEnv('PATH', bin);
    vi.stubEnv('E2E_BROWSERS_PATH', path.join(bin, 'browsers'));
    onHost('linux', 501);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(bin, { recursive: true, force: true });
  });

  it('installs each browser its own libraries, with xvfb for Chromium and the CJK fonts for both', async () => {
    const fonts = ['fonts-ipafont-gothic', 'fonts-wqy-zenhei', 'fonts-tlwg-loma-otf', 'fonts-freefont-ttf', 'fonts-unifont'];
    system(['libasound2t64', 'libgtk-3-0', 'xvfb', ...fonts]);

    const { update, packages } = await install('chromium');
    expect(update).toBe('apt-get update');
    expect(packages).toEqual(expect.arrayContaining(['libnss3', 'libgbm1', 'libasound2t64', 'libgtk-3-0', 'xvfb', ...fonts]));
    expect(packages).not.toContain('libdbus-glib-1-2');

    rmSync(path.join(bin, 'commands'));
    const firefox = (await install('firefox')).packages;
    expect(firefox).toEqual(expect.arrayContaining(['libdbus-glib-1-2', 'libxt6', 'libasound2t64', ...fonts]));
    expect(firefox).not.toEqual(expect.arrayContaining(['libnss3']));
    expect(firefox).not.toContain('xvfb');

    rmSync(path.join(bin, 'commands'));
    const both = (await install('chromium', 'firefox', 'webkit')).packages!;
    expect(both).toEqual(expect.arrayContaining(['libnss3', 'libdbus-glib-1-2', 'xvfb']));
    expect(new Set(both).size).toBe(both.length);
  });

  it('leaves out an optional package the system does not have and says so', async () => {
    system(['libnss3', 'xvfb']);
    const { packages } = await install('chromium');
    expect(packages).toContain('xvfb');
    expect(packages).not.toContain('fonts-unifont');
    expect(logs).toEqual([expect.stringContaining('fonts-unifont')]);
  });

  it('runs no package manager for WebKit, which bundles its libraries, even where apt-get is missing', async () => {
    expect(await install('webkit')).toEqual({ update: undefined, packages: undefined });
  });

  it.each<[string, string | undefined, string]>([
    ['a browser without a build for the host', undefined, 'firefox has no build for'],
    ['an invalid E2E_DOWNLOAD_HOST', 'not a url', 'E2E_DOWNLOAD_HOST must be an http:// or https:// URL'],
  ])('refuses %s before it installs a package for any requested browser', async (_case, downloadHost, message) => {
    system([]);
    onHost('linux', 501);
    const pinned = PINNED.firefox[HOST];
    if (downloadHost === undefined) delete PINNED.firefox[HOST];
    const previousHost = process.env['E2E_DOWNLOAD_HOST'];
    if (downloadHost !== undefined) process.env['E2E_DOWNLOAD_HOST'] = downloadHost;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(await main(['install', 'chromium', 'firefox', '--with-deps'])).toBe(1);
      expect(stderr.mock.calls.map(([text]) => String(text)).join('')).toContain(message);
      expect(commands()).toEqual([]);
    } finally {
      stderr.mockRestore();
      if (pinned !== undefined) PINNED.firefox[HOST] = pinned;
      if (previousHost === undefined) delete process.env['E2E_DOWNLOAD_HOST'];
      else process.env['E2E_DOWNLOAD_HOST'] = previousHost;
    }
  });
});

describe.skipIf(process.platform === 'win32')('install on Linux with an installed build', () => {
  let bin: string;

  const install = async (browsers: readonly ('firefox' | 'webkit')[], listing: string) => {
    const previous = browsers.map((browser) => PINNED[browser][HOST]);
    for (const browser of browsers) {
      PINNED[browser][HOST] = { version: 'v9', url: 'https://downloads.test/build.tar.gz', sha256: '', executable: 'build/e2e-browser-cdp' };
      const directory = path.join(bin, `${browser}-v9`);
      mkdirSync(path.join(directory, 'build'), { recursive: true });
      for (const file of ['INSTALLATION_COMPLETE', 'build/e2e-browser-cdp', 'build/e2e-cdp']) writeFileSync(path.join(directory, file), '');
    }
    writeFileSync(path.join(bin, 'ldd'), `#!/bin/sh\n[ "$1" = --version ] && echo 'ldd (GNU libc) 2.36' && exit\n[ "\${1##*/}" = e2e-cdp ] && printf '%s\\n' "${listing}"\nexit 0\n`, { mode: 0o755 });
    const output = { stdout: '', stderr: '' };
    const streams = (['stdout', 'stderr'] as const).map((name) => vi.spyOn(process[name], 'write').mockImplementation((text) => {
      output[name] += String(text);
      return true;
    }));
    try {
      const code = await main(['install', ...browsers]);
      return { code, ...output };
    } finally {
      for (const stream of streams) stream.mockRestore();
      for (const [index, browser] of browsers.entries()) {
        const build = previous[index];
        if (build === undefined) delete PINNED[browser][HOST];
        else PINNED[browser][HOST] = build;
      }
    }
  };

  beforeEach(() => {
    bin = mkdtempSync(path.join(tmpdir(), 'e2e-ldd-'));
    vi.stubEnv('PATH', bin);
    vi.stubEnv('E2E_BROWSERS_PATH', bin);
    onHost('linux', 501);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(bin, { recursive: true, force: true });
  });

  it('fails where glibc is too old for Firefox, and still reports an installed WebKit, which bundles its own', async () => {
    const listing = "./e2e-cdp: /lib/libc.so.6: version \\`GLIBC_2.39' not found (required by ./e2e-cdp)";
    expect(await install(['firefox', 'webkit'], listing)).toEqual({
      code: 1,
      stdout: expect.stringMatching(/^WebKit is already installed at \S+\n$/),
      stderr: expect.stringMatching(/^firefox cannot launch: it needs glibc 2\.39 or newer \(this system has glibc 2\.36\)(?!.*--with-deps).*\n$/),
    });
    expect((await install(['webkit'], listing)).code).toBe(0);
  });

  it('says a browser that only lacks system libraries cannot launch yet', async () => {
    expect(await install(['firefox'], '\tlibgtk-3.so.0 => not found')).toEqual({
      code: 0,
      stderr: '',
      stdout: expect.stringMatching(/^Firefox is already installed at \S+, but firefox cannot launch: a system library is missing \(libgtk-3\.so\.0\); run .*--with-deps/),
    });
  });
});
