import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Connection } from '@e2e-dev/dom/cdp';
import type { WebEngine } from '../../src/index.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { testPage, call, openHandle, startWorker, type OpenedHandle, type AnyWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 30_000 });

interface Booted {
  readonly engine: WebEngine;
  readonly worker: AnyWorker;
  opened: OpenedHandle;
}

describe('app permissions', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app.close();
  });

  async function boot(permissions?: Readonly<Record<string, 'grant' | undefined>> | 'all'): Promise<Booted> {
    const { engine, worker } = await startWorker({ app: { url: app.url, permissions } });
    return { engine, worker, opened: await openHandle(worker) };
  }

  async function shutdown(booted: Booted): Promise<void> {
    await booted.opened.close();
    await booted.worker.dispose({ signal: AbortSignal.timeout(30_000) });
  }

  async function copy(booted: Booted, text: string): Promise<string> {
    const { handle } = booted.opened;
    await handle.navigate({ url: app.url }, operation());
    return (await testPage(handle)).evaluate(async (value) => {
      try {
        await navigator.clipboard.writeText(value);
        return await navigator.clipboard.readText();
      } catch (error) {
        return String(error);
      }
    }, text);
  }

  it('gives every page the clipboard the target grants, after a restart and a context reset too', async () => {
    const booted = await boot({ 'clipboard-read': 'grant', 'clipboard-write': 'grant' });
    try {
      expect(await copy(booted, 'first')).toBe('first');
      await booted.opened.handle.openApp({ restart: true }, operation());
      expect(await copy(booted, 'second')).toBe('second');
      await booted.opened.handle.reset(operation());
      expect(await copy(booted, 'third')).toBe('third');
    } finally {
      await shutdown(booted);
    }
  });

  it('grants every permission the browser grants for \'all\', the clipboard among them', async () => {
    const booted = await boot('all');
    try {
      expect(await copy(booted, 'everything')).toBe('everything');
    } finally {
      await shutdown(booted);
    }
  });

  it.each(['localNetworkAccess', 'videoCapture'])("opens a handle under 'all' on a browser that refuses %s as unknown, granting the rest", async (refused) => {
    const booted = await boot('all');
    const send = Connection.prototype.send;
    const attempts: string[][] = [];
    const spy = vi.spyOn(Connection.prototype, 'send').mockImplementation(async function (this: Connection, method, params, session) {
      if (method === 'Browser.grantPermissions') {
        const { permissions } = params as { permissions: string[] };
        attempts.push(permissions);
        if (permissions.includes(refused)) throw new Error(`Unknown permission type: ${refused}`);
      }
      return send.call(this, method, params, session);
    });
    try {
      await booted.opened.close();
      booted.opened = await openHandle(booted.worker);
      expect(attempts.map((names) => names.includes(refused))).toEqual([true, false]);
      expect(await copy(booted, 'the rest')).toBe('the rest');
    } finally {
      spy.mockRestore();
      await shutdown(booted);
    }
  });

  it('grants local-network-access under every Chromium name for it, and the one name an older Chromium knows', async () => {
    const booted = await boot({ 'local-network-access': 'grant' });
    const states = async () => {
      const { handle } = booted.opened;
      await handle.navigate({ url: app.url }, operation());
      return (await testPage(handle)).evaluate(() => Promise.all(['local-network-access', 'local-network', 'loopback-network'].map(async (name) => {
        try {
          return (await navigator.permissions.query({ name } as unknown as PermissionDescriptor)).state;
        } catch {
          return 'unknown';
        }
      })));
    };
    const send = Connection.prototype.send;
    try {
      expect(await states()).toEqual(['granted', 'granted', 'granted']);
      const spy = vi.spyOn(Connection.prototype, 'send').mockImplementation(async function (this: Connection, method, params, session) {
        if (method === 'Browser.grantPermissions' && (params as { permissions: string[] }).permissions.includes('localNetwork')) {
          throw new Error('Unknown permission type: localNetwork');
        }
        return send.call(this, method, params, session);
      });
      try {
        await booted.opened.close();
        booted.opened = await openHandle(booted.worker);
      } finally {
        spy.mockRestore();
      }
      expect((await states())[0]).toBe('granted');
    } finally {
      await shutdown(booted);
    }
  });

  it('leaves the clipboard refused when the target grants nothing', async () => {
    const booted = await boot();
    try {
      expect(await copy(booted, 'denied')).toMatch(/NotAllowedError/);
    } finally {
      await shutdown(booted);
    }
  });
});
