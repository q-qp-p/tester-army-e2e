import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EngineError } from '@e2e-dev/core/engine';
import type { StorageBackend } from '../../src/state/lifecycle.ts';
import { deferred, observed } from '../helpers/engine.ts';
import { harness, type HarnessOptions } from '../helpers/harness.ts';
import { createIosRunner } from '../helpers/state-fixtures.ts';

const local = vi.hoisted((): { backend?: StorageBackend } => ({}));

vi.mock('../../src/state/index.ts', async (original) => ({ ...(await original<object>()), createLocalStorageBackend: () => local.backend }));

const call = { signal: new AbortController().signal, origin: 'test', timeoutMs: 5_000 } as const;
const snapshot = { data: new Blob(['session']) };

async function slot(set: StorageBackend['set'], get: StorageBackend['get'] = async () => snapshot, options: HarnessOptions = { bundleId: 'com.example.app' }) {
  const clear = vi.fn<StorageBackend['clear']>(async () => {});
  local.backend = { get, set, clear };
  const on = (hostPlatform: NodeJS.Platform) => harness(options, options.bundleId !== undefined, createIosRunner(new Map(), { hostPlatform }).runner);
  const original = on('darwin');
  const prepared = await original.prepare();
  const resource = prepared.resources![0]!;
  await original.start({ resource });
  const handle = await original.open();
  return {
    original, handle, clear, resource, receiptDir: resource.receiptDir!,
    replace: () => on('darwin').start({ resource }),
    withoutStorage: () => on('linux'),
  };
}

describe('storage receipts', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('clears a failed capture before a replacement worker can reuse the signed-in app', async () => {
    const { handle, clear, replace } = await slot(async () => {}, async ({ onMutate }) => {
      onMutate?.();
      throw new EngineError('ENGINE_FAILURE', 'capture failed', { retryable: false });
    });
    await expect(handle.storage!.get(call)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await replace();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('revokes a restore queued behind launch before worker cleanup and device reuse', async () => {
    const restore = vi.fn(async () => {});
    const { original, handle, clear, replace } = await slot(restore);
    await handle.storage!.get(call);
    const launch = deferred<object>();
    original.fake.respond('openApp', () => launch.promise);
    const opening = handle.openApp!(undefined, call);
    await vi.waitFor(() => expect(original.fake.methods()).toContain('openApp'));
    const restoring = handle.storage!.set(snapshot, call);
    const operations = Promise.allSettled([opening, restoring]);
    const disposal = original.worker.dispose({ ...call, reuseSignal: new AbortController().signal });
    launch.resolve({ appBundleId: 'com.example.app' });
    await disposal;
    expect((await operations)[1]).toMatchObject({ status: 'rejected', reason: { code: 'INVALID_STATE' } });
    expect(restore).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledTimes(1);
    await replace();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('deducts time spent waiting for a launch from the restore budget', async () => {
    const restore = vi.fn<StorageBackend['set']>(async () => {});
    const { original, handle } = await slot(restore);
    const launch = deferred<object>();
    original.fake.respond('openApp', () => launch.promise);
    const opening = handle.openApp!(undefined, call);
    await vi.waitFor(() => expect(original.fake.methods()).toContain('openApp'));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const restoring = handle.storage!.set(snapshot, call);
      vi.setSystemTime(Date.now() + 4_000);
      launch.resolve({ appBundleId: 'com.example.app' });
      await Promise.all([opening, restoring]);
      expect(restore.mock.calls[0]?.[1].timeoutMs).toBe(1_000);
    } finally {
      vi.useRealTimers();
      await handle.dispose(call);
    }
  });

  it('starts the pinned app fresh after restoring storage into an open handle', async () => {
    const { original, handle } = await slot(async () => {});
    await handle.openApp!(undefined, call);
    await handle.storage!.set(snapshot, call);
    await expect(handle.observe!({}, call)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!({ launchArguments: ['--restored'] }, call);
    expect(original.fake.lastArgs('openApp')).toMatchObject({ relaunch: true, arguments: ['--restored'] });
    await handle.dispose(call);
  });

  it('blocks replacements before the first mutation and recovers after a late restore settles', async () => {
    const started = deferred();
    const finish = deferred();
    const { original, handle, clear, replace, resource, withoutStorage } = await slot(async () => {
      started.resolve();
      await finish.promise;
    });
    const pending = handle.storage!.set(snapshot, call);
    await started.promise;
    try {
      await expect(replace()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('undrained') });
      await expect(withoutStorage().start({ resource })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('undrained') });
      await expect(handle.dispose({ ...call, timeoutMs: 10 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      expect(clear).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await pending;
    }
    await original.open();
    expect(clear).toHaveBeenCalledTimes(1);
    await replace();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('closes the device within the cleanup budget when a restore never settles, and keeps it from the next worker', async () => {
    const { original, handle, clear, replace } = await slot(() => new Promise(() => undefined));
    await expect(handle.storage!.set(snapshot, { ...call, timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const before = original.fake.calls.length;
    await expect(original.worker.dispose({ ...call, timeoutMs: 30 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(original.fake.methods(before)).toEqual(['close']);
    await expect(replace()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('undrained') });
    expect(clear).not.toHaveBeenCalled();
  });

  it('drains a device command under way before it clears every app the handle touched', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mobile-receipt-'));
    const build = join(root, 'app.app');
    writeFileSync(build, '');
    try {
      const { original, handle, clear } = await slot(async () => {}, undefined, { appPath: build });
      const events: string[] = [];
      clear.mockImplementation(async ({ appId }) => { events.push(`clear ${appId}`); });
      const opened = deferred<object>();
      original.fake.respond('openApp', () => opened.promise.then((app) => {
        events.push('opened');
        return app;
      }));
      for (const bundleId of ['com.example.a', 'com.example.b']) {
        original.fake.respond('installApp', () => ({ bundleId, system: false }));
        await original.surface.installApp(build, {}, call);
        await handle.storage!.set(snapshot, call);
      }
      const aborted = new AbortController();
      const opening = original.surface.openApp('com.example.b', {}, { ...call, signal: aborted.signal });
      await vi.waitFor(() => expect(original.fake.methods()).toContain('openApp'));
      aborted.abort();
      await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
      const ending = handle.dispose(call);
      await new Promise((resolve) => setImmediate(resolve));
      opened.resolve({ bundleId: 'com.example.b' });
      await ending;
      expect(events).toEqual(['opened', 'clear com.example.a', 'clear com.example.b']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a worker without storage on a dirty device, and closes the device it opened, until one clears it', async () => {
    const { handle, clear, replace, resource, withoutStorage } = await slot(async () => {});
    await handle.storage!.set(snapshot, call);
    clear.mockRejectedValueOnce(new EngineError('ENGINE_FAILURE', 'cleanup failed', { retryable: false }));
    await expect(handle.dispose(call)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    const refused = withoutStorage();
    await expect(refused.start({ resource })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });
    expect(refused.fake.of('close')).toHaveLength(1);
    await replace();
    expect(clear).toHaveBeenCalledTimes(2);
    await withoutStorage().start({ resource });
  });

  it('invalidates observed nodes when a restore mutates but has not settled by its deadline', async () => {
    const finish = deferred();
    const { original, handle } = await slot(async (_state, { onMutate }) => {
      onMutate?.();
      await finish.promise;
    });
    await handle.openApp!(undefined, call);
    const about = await observed(original, 'About');
    try {
      await expect(handle.storage!.set(snapshot, { ...call, timeoutMs: 25 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await expect(handle.perform!(about.ref, { kind: 'tap' }, call)).rejects.toMatchObject({ code: 'NODE_STALE' });
    } finally {
      finish.resolve();
      await handle.dispose(call);
    }
  });

  it('pins receipts directly under the original temp root and preserves write and read failures', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mobile-receipt-'));
    const variable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
    vi.stubEnv(variable, root);
    try {
      const set = vi.fn(async () => {});
      const { handle, replace, receiptDir } = await slot(set);
      expect(dirname(receiptDir)).toBe(root);
      vi.stubEnv(variable, join(root, 'other'));
      writeFileSync(receiptDir, 'not a directory');
      await expect(handle.storage!.set(snapshot, call)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', cause: expect.any(Error) });
      expect(set).not.toHaveBeenCalled();
      rmSync(receiptDir);
      await handle.storage!.set(snapshot, call);
      const files = readdirSync(receiptDir);
      expect(files).toHaveLength(1);
      for (const corrupt of ['{', '{"undrained":false,"appIds":[123]}']) {
        writeFileSync(join(receiptDir, files[0]!), corrupt);
        await expect(replace()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', cause: expect.any(Error) });
      }
      await handle.dispose(call);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
