import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineDoctorOptions } from '@e2e-dev/core/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { web, type BrowserProvider } from '../../src/index.ts';

let projectRoot: string;

beforeEach(() => {
  projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-web-doctor-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(projectRoot, { recursive: true, force: true });
});

const info = (): EngineDoctorOptions => ({
  projectRoot,
  headed: false,
  signal: new AbortController().signal,
  onEvent: () => {},
});

const provider: BrowserProvider = {
  name: 'toy-cloud',
  acquire: async () => ({ id: 'lease-0', cdpEndpoint: 'wss://0.example' }),
  release: async () => undefined,
};

describe('web doctor', () => {
  it('skips the browser check for a CDP attach and a browser provider', async () => {
    expect(await web({ app: { url: 'https://app.example' }, connect: { cdpEndpoint: async () => 'http://127.0.0.1:9222' } }).doctor!(info())).toEqual([
      { id: 'browser', status: 'skip', message: 'the browser is attached over CDP' },
    ]);
    expect(await web({ app: { url: 'https://app.example' }, browser: provider }).doctor!(info())).toEqual([{ id: 'browser', status: 'skip', message: 'browsers come from the "toy-cloud" provider' }]);
  });

  it('warns that a local launch downloads the browser its cache does not hold', async () => {
    vi.stubEnv('E2E_BROWSERS_PATH', projectRoot);
    for (const app of [{ url: 'https://app.example' }, { service: 'frontend' }]) {
      expect(await web({ app }).doctor!(info())).toEqual([
        { id: 'browser', status: 'warn', message: 'chromium is not installed; the first run downloads it, or run "npx @e2e-dev/web install chromium" now' },
      ]);
    }
  });

  it.each([undefined, ''])('fails Basic password %j, as start would', async (password) => {
    vi.stubEnv('E2E_BROWSERS_PATH', projectRoot);
    const checks = await web({ app: { url: 'https://app.example', basicAuth: { username: 'qa', password } } }).doctor!(info());
    expect(checks).toContainEqual({ id: 'basic-auth', status: 'fail', message: expect.stringContaining('app.basicAuth.password is undefined or empty') });
  });

  it('fails an init script file that does not read, as prepare would', async () => {
    writeFileSync(path.join(projectRoot, 'present.js'), 'window.present = true;');
    const engine = web({ app: { url: 'https://app.example' }, initScripts: [{ path: 'present.js' }, { path: 'missing.js' }], connect: { cdpEndpoint: async () => 'http://127.0.0.1:9222' } });
    const [scripts] = await engine.doctor!(info());
    expect(scripts).toMatchObject({ id: 'init-scripts', status: 'fail' });
    expect(scripts?.message).toContain('missing.js');
    const present = web({ app: { url: 'https://app.example' }, initScripts: [{ path: 'present.js' }], connect: { cdpEndpoint: async () => 'http://127.0.0.1:9222' } });
    expect((await present.doctor!(info()))[0]).toEqual({ id: 'init-scripts', status: 'pass', message: '1 script reads' });
  });
});
