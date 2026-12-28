import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostLibraryGaps, libraryGapsMessage, type HostLibraryProbe } from '../../src/host-libraries.ts';

const LISTING = [
  '\tlinux-vdso.so.1 (0x0000ffff9d0f2000)',
  '\tlibdl.so.2 => /lib/aarch64-linux-gnu/libdl.so.2 (0x0000ffff8f6a0000)',
  '\tlibglib-2.0.so.0 => not found',
  '\tlibnss3.so => not found',
  '\t/lib/ld-linux-aarch64.so.1 (0x0000ffff9d0b5000)',
  '',
].join('\n');

const missingHostLibraries = async (executable: string, env: NodeJS.ProcessEnv, probe?: HostLibraryProbe) => (await hostLibraryGaps([executable], env, probe)).missing;

describe('hostLibraryGaps', () => {
  let directory: string;
  let executable: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'e2e-host-libraries-'));
    executable = path.join(directory, 'chrome-headless-shell');
    for (const name of ['chrome-headless-shell', 'libEGL.so', 'libvulkan.so.1', 'icudtl.dat']) writeFileSync(path.join(directory, name), '');
    mkdirSync(path.join(directory, 'locales.so'));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('asks ldd about the executable and the libraries beside it, once per missing name', async () => {
    const asked: Array<{ file: string; searchPath: string | undefined }> = [];
    const missing = await missingHostLibraries(executable, { LD_LIBRARY_PATH: '/opt/lib' }, {
      platform: 'linux',
      ldd: async (file, env) => {
        asked.push({ file: path.basename(file), searchPath: env['LD_LIBRARY_PATH'] });
        return path.basename(file) === 'libEGL.so' ? '\tlibnss3.so => not found\n\tlibX11.so.6 => not found\n' : LISTING;
      },
    });
    expect(asked.map((ask) => ask.file).toSorted()).toEqual(['chrome-headless-shell', 'libEGL.so', 'libvulkan.so.1']);
    expect(new Set(asked.map((ask) => ask.searchPath))).toEqual(new Set(['/opt/lib:$ORIGIN']));
    expect(missing.toSorted()).toEqual(['libX11.so.6', 'libglib-2.0.so.0', 'libnss3.so']);
  });

  it('names only the libraries a listing marks not found', async () => {
    const listed = (listing: string) => missingHostLibraries(executable, {}, { platform: 'linux', ldd: async (file) => (file === executable ? listing : '') });
    expect(await listed(LISTING)).toEqual(['libglib-2.0.so.0', 'libnss3.so']);
    expect(await listed('\tnot a dynamic executable\n')).toEqual([]);
  });

  it('searches the directory of the file alone when the environment names no path', async () => {
    for (const env of [{}, { LD_LIBRARY_PATH: '' }]) {
      const searchPaths = new Set<string | undefined>();
      await missingHostLibraries(executable, env, {
        platform: 'linux',
        ldd: async (_file, lddEnv) => {
          searchPaths.add(lddEnv['LD_LIBRARY_PATH']);
          return '';
        },
      });
      expect(searchPaths).toEqual(new Set(['$ORIGIN']));
    }
  });

  describe('with an ldd on the PATH', () => {
    let bin: string;

    const withLdd = (script: string): NodeJS.ProcessEnv => {
      writeFileSync(path.join(bin, 'ldd'), `#!/bin/sh\n${script}\n`);
      chmodSync(path.join(bin, 'ldd'), 0o755);
      return { PATH: bin };
    };

    beforeEach(() => {
      bin = mkdtempSync(path.join(tmpdir(), 'e2e-host-libraries-bin-'));
    });

    afterEach(() => {
      rmSync(bin, { recursive: true, force: true });
    });

    it.skipIf(process.platform === 'win32')('reads what ldd prints for each file, with the search path it was given', async () => {
      const env = withLdd('printf "\\tlib%s.so => not found\\n" "${1##*/}"\nprintf "\\t%s => not found\\n" "$LD_LIBRARY_PATH"');
      const missing = await missingHostLibraries(executable, { ...env, LD_LIBRARY_PATH: '/opt/lib' }, { platform: 'linux' });
      expect(missing.toSorted()).toEqual(['/opt/lib:$ORIGIN', 'libchrome-headless-shell.so', 'liblibEGL.so.so', 'liblibvulkan.so.1.so']);
    });

    it.skipIf(process.platform === 'win32')('names the highest version each library lacks and the glibc present, whatever ldd exits with', async () => {
      const env = withLdd(`if [ "$1" = --version ]; then echo 'ldd (Debian GLIBC 2.31-13+deb11u14) 2.31'; exit; fi
cat <<'END'
./e2e-cdp: /lib/x86_64-linux-gnu/libc.so.6: version \`GLIBC_2.4' not found (required by ./e2e-cdp)
./e2e-cdp: /lib/x86_64-linux-gnu/libc.so.6: version \`GLIBC_2.39' not found (required by ./e2e-cdp)
./e2e-cdp: /lib/x86_64-linux-gnu/libm.so.6: version \`GLIBC_2.34' not found (required by ./e2e-cdp)
libxul.so: /usr/lib/x86_64-linux-gnu/libstdc++.so.6: version \`GLIBCXX_3.4.29' not found (required by libxul.so)
	libc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x0000ffff85ac0000)
END
exit 1`);
      const gaps = await hostLibraryGaps([executable], { PATH: `${env['PATH']!}:/bin:/usr/bin` }, { platform: 'linux' });
      expect(gaps).toEqual({ missing: [], outdated: [{ library: 'glibc', needed: '2.39', present: '2.31' }, { library: 'libstdc++.so.6', needed: 'GLIBCXX_3.4.29' }] });
      expect(libraryGapsMessage('firefox', gaps)).toBe(
        'firefox cannot launch: it needs glibc 2.39 or newer (this system has glibc 2.31) and a libstdc++.so.6 that provides GLIBCXX_3.4.29; installing packages does not fix this, so use a newer Linux release or container image',
      );
      expect(libraryGapsMessage('firefox', { missing: [], outdated: gaps.outdated.slice(1) })).toBe(
        'firefox cannot launch: it needs a libstdc++.so.6 that provides GLIBCXX_3.4.29; update it, or fix the LD_LIBRARY_PATH that selects an older copy',
      );
    });

    it.skipIf(process.platform === 'win32')('kills an ldd that outlives its time or the signal, with the loader it started, and reports nothing', async () => {
      const env = withLdd(`printf "\\tlibnss3.so => not found\\n"\n/bin/sleep 30 &\necho $! > "${bin}/\${1##*/}.pid"\nwait`);
      const loaders = ['chrome-headless-shell', 'libEGL.so', 'libvulkan.so.1'].map((name) => path.join(bin, `${name}.pid`));
      const alive = (loader: string): boolean => {
        try {
          const pid = Number(readFileSync(loader, 'utf8'));
          if (!Number.isInteger(pid) || pid <= 0) return false;
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const stopped = async (probe: { timeoutMs?: number; signal?: AbortSignal }, stop: () => void): Promise<void> => {
        for (const loader of loaders) rmSync(loader, { force: true });
        const missing = missingHostLibraries(executable, env, { platform: 'linux', ...probe });
        try {
          const deadline = Date.now() + 10_000;
          while (!loaders.every(alive)) {
            if (Date.now() > deadline) {
              throw new Error('not every ldd run started its loader within 10 s');
            }

            await sleep(10);
          }
        } finally {
          stop();
        }

        const killed = Date.now();
        expect(await missing).toEqual([]);
        expect(Date.now() - killed).toBeLessThan(4_000);
        await expect.poll(() => loaders.some(alive)).toBe(false);
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await stopped({ timeoutMs: 300 }, () => vi.advanceTimersByTime(300));
      } finally {
        vi.useRealTimers();
      }

      const controller = new AbortController();
      await stopped({ signal: controller.signal }, () => controller.abort());
      for (const loader of loaders) rmSync(loader, { force: true });
      expect(await missingHostLibraries(executable, env, { platform: 'linux', signal: controller.signal })).toEqual([]);
      await expect.poll(() => loaders.some(alive)).toBe(false);
    });
  });

  it('reports nothing when ldd is absent or cannot read the file', async () => {
    expect(await missingHostLibraries(executable, {}, { platform: 'linux', ldd: async () => undefined })).toEqual([]);
  });

  it.runIf(process.platform === 'linux')('resolves every library of a binary that runs here with the host ldd', async () => {
    expect(await missingHostLibraries(process.execPath, process.env)).toEqual([]);
  });

  it('never runs ldd off Linux', async () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const missing = await missingHostLibraries(executable, {}, {
        platform,
        ldd: async () => {
          throw new Error('ldd ran');
        },
      });
      expect(missing).toEqual([]);
    }
  });
});

describe('libraryGapsMessage', () => {
  it('lists the first five libraries and counts the rest', () => {
    const libraries = ['a.so', 'b.so', 'c.so', 'd.so', 'e.so', 'f.so', 'g.so'];
    expect(libraryGapsMessage('chromium', { missing: libraries, outdated: [] })).toBe(
      'chromium cannot launch: 7 system libraries are missing (a.so, b.so, c.so, d.so, e.so and 2 more); run "npx @e2e-dev/web install chromium --with-deps" (pnpm: "pnpm exec e2e-web install chromium --with-deps")',
    );
    expect(libraryGapsMessage('chromium', { missing: ['libnss3.so'], outdated: [] })).toBe(
      'chromium cannot launch: a system library is missing (libnss3.so); run "npx @e2e-dev/web install chromium --with-deps" (pnpm: "pnpm exec e2e-web install chromium --with-deps")',
    );
  });
});
