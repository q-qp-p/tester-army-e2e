/**
 * `SharedProcesses` under `startDeclaredProcesses`, the one flow a run and
 * a live session both start app processes through: attempts on fresh loads
 * of one config share its app command, whatever else each opens, a process
 * that is stopping is started afresh only once it is gone, and a shared
 * start outlives the attempt that began it.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppProcesses } from '@e2e-dev/core/lib/run/managed-process';
import type { ProcessPool } from '@e2e-dev/core/lib/run/process-pool';
import type { Target } from '@e2e-dev/core/lib/types';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { freePort } from '../helpers/free-port.ts';
import { startupLog, writeStartupScripts } from '../helpers/startup-scripts.ts';

const provisionModule = '@e2e-dev/core/lib/run/provision';
const { startDeclaredProcesses } = (await import(provisionModule)) as typeof import('@e2e-dev/core/lib/run/provision');
const poolModule = '@e2e-dev/core/lib/run/process-pool';
const { SharedProcesses } = (await import(poolModule)) as typeof import('@e2e-dev/core/lib/run/process-pool');
const resolveModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');
const debugModule = '@e2e-dev/core/lib/internal/debug';
const { DebugTrace } = (await import(debugModule)) as typeof import('@e2e-dev/core/lib/internal/debug');

/** How long a test waits for the app process to start: vitest's 1 s default is too short on a loaded machine. */
const PROCESS_POLL = { timeout: 5_000 };

describe('SharedProcesses', { timeout: 30_000 }, () => {
  let dir: string;
  let port: number;
  let url: string;
  let command: { readonly executable: string; readonly args: readonly string[] };
  /** Actual processes, with each stop shared by the pool and teardown. */
  let started: AppProcesses[];
  /** Calls waiting on the pool, which may reject before their processes stop. */
  let starting: Promise<unknown>[];
  /** Actual starts, including the cleanup they await when aborted. */
  let launching: Promise<unknown>[];
  /** Aborts the starts a failed test left waiting. */
  let teardown: AbortController;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-shared-apps-'));
    started = [];
    starting = [];
    launching = [];
    teardown = new AbortController();
    writeStartupScripts(dir);
    port = await freePort();
    url = `http://127.0.0.1:${port}`;
    command = { executable: process.execPath, args: ['server.cjs', String(port)] };
  });

  /** Stops both acquired processes and starts abandoned by their callers. */
  const stopProcesses = async () => {
    teardown.abort();
    await Promise.allSettled(starting);
    await Promise.allSettled(launching);
    for (const processes of started) await processes.stop(() => undefined);
  };

  afterEach(async () => {
    await stopProcesses();
    rmSync(dir, { recursive: true, force: true });
  });

  /** One config load, as a live session loads it: one target per declaration, named t0, t1, and so on. */
  const load = (...declared: Pick<Target, 'app'>[]) =>
    resolveConfig(
      { targets: declared.map((target, index) => ({ name: `t${index}`, engine: createFakeEngine({ platform: 'kiosk' }).engine, ...target })) } as never,
      { projectRoot: dir, env: {} },
    );

  /** Tracks the pool's actual starts and shares each stop with teardown. */
  const trackStarts = (pool: InstanceType<typeof SharedProcesses>): ProcessPool => ({
    acquire: (key, launch, signal) => pool.acquire(key, (scope) => {
      const pending = launch(scope).then((processes) => {
        let stopping: Promise<void> | undefined;
        const tracked: AppProcesses = { stop: (onFailure) => stopping ??= processes.stop(onFailure) };
        started.push(tracked);
        return tracked;
      });
      launching.push(pending);
      return pending;
    }, signal),
  });

  const start = (
    pool: InstanceType<typeof SharedProcesses>,
    config: ReturnType<typeof load>,
    name = 't0',
    signal: AbortSignal = new AbortController().signal,
  ) => {
    const opening = startDeclaredProcesses(
      config.targets.filter((target) => target.name === name),
      config.projectRoot,
      { ci: false },
      AbortSignal.any([signal, teardown.signal]),
      new DebugTrace(false),
      { pool: trackStarts(pool) },
    );
    starting.push(opening.catch(() => undefined));
    return opening;
  };

  const serving = async (): Promise<boolean> => fetch(url).then((response) => response.ok, () => false);

  /** A server whose SIGTERM handler can hold shutdown or record its project. */
  const shutdownCommand = (onStop: string) => {
    writeFileSync(path.join(dir, 'shutdown.cjs'), `
const fs = require('node:fs');
process.on('SIGTERM', () => { ${onStop} });
require('./server.cjs');
`);
    return { ...command, args: ['shutdown.cjs', String(port)] };
  };

  it('shares the app command sessions on fresh loads both declare, whatever page each opens', async () => {
    /** A fresh load of one config: t0 opens the app's root, t1 a page of it, on one command. */
    const config = () => load({ app: { url, command } }, { app: { url: `${url}/m`, command } });
    const pool = new SharedProcesses();
    const first = await start(pool, config());
    const second = await start(pool, config(), 't1');
    const third = await start(pool, config());
    expect(startupLog(dir)).toBe('app\n');
    await first.stop(() => undefined);
    expect(await serving()).toBe(true);
    await third.stop(() => undefined);
    expect(await serving()).toBe(true);
    await second.stop(() => undefined);
    expect(await serving()).toBe(false);
  });

  it('waits for a process that is stopping before it starts it again', async () => {
    const config = load({ app: { url, command } });
    const pool = new SharedProcesses();
    const first = await start(pool, config);
    const stopping = first.stop(() => undefined);
    const second = await start(pool, config);
    await stopping;
    expect(startupLog(dir)).toBe('app\napp\n');
    expect(await serving()).toBe(true);
    await second.stop(() => undefined);
    expect(await serving()).toBe(false);
  });

  it('keeps starting a shared process when the attempt that began it is aborted while another waits', async () => {
    const config = load({ app: { url, command } });
    const pool = new SharedProcesses();
    const aborted = new AbortController();
    const first = start(pool, config, 't0', aborted.signal);
    const second = start(pool, config);
    aborted.abort();
    // The attempt that gave up stops waiting at once; the start goes on for the other.
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    await second;
    expect(await serving()).toBe(true);
    await (await second).stop(() => undefined);
    expect(await serving()).toBe(false);
  });

  it('aborts a hung start once every attempt waiting on it gave up, stopping the process it started', async () => {
    // The server answers, but the readiness probe never does: the start hangs with the process up.
    const config = load({ app: { url, readyUrl: 'http://127.0.0.1:1/', command: { ...command, startupTimeout: 600_000 } } });
    const pool = new SharedProcesses();
    const cancel = new AbortController();
    const opening = start(pool, config, 't0', cancel.signal);
    await expect.poll(serving, PROCESS_POLL).toBe(true);
    cancel.abort();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    // Nobody holds the abandoned start, so the pool stops what it spawned.
    await Promise.allSettled(launching);
    expect(await serving()).toBe(false);
    // The next attempt starts it afresh rather than waiting on the abandoned start.
    const retry = new AbortController();
    const again = start(pool, config, 't0', retry.signal);
    await expect.poll(serving, PROCESS_POLL).toBe(true);
    retry.abort();
    await expect(again).rejects.toMatchObject({ code: 'CANCELLED' });
    await Promise.allSettled(launching);
    expect(await serving()).toBe(false);
    expect(startupLog(dir)).toBe('app\napp\n');
  });

  it.skipIf(process.platform === 'win32')('waits for a stop already running in the pool when teardown begins', async () => {
    const stoppingFile = path.join(dir, 'stopping');
    const releaseFile = path.join(dir, 'release-stop');
    const config = load({ app: { url, command: shutdownCommand(`
      fs.writeFileSync('stopping', 'started');
      setInterval(() => { if (fs.existsSync('release-stop')) process.exit(0); }, 10);
    `) } });
    const first = await start(new SharedProcesses(), config);
    const stopping = first.stop(() => undefined);
    let cleaning: Promise<void> | undefined;
    try {
      await expect.poll(() => existsSync(stoppingFile), PROCESS_POLL).toBe(true);
      let cleaned = false;
      cleaning = stopProcesses().then(() => { cleaned = true; });
      // An HTTP round trip also lets a prematurely completed teardown finish its microtasks.
      expect(await serving()).toBe(true);
      expect(cleaned).toBe(false);
    } finally {
      writeFileSync(releaseFile, 'released');
      await stopping;
      await cleaning;
    }
    expect(await serving()).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('keeps the project until shutdown completes in the actual afterEach hook', async ({ onTestFinished }) => {
    const evidence = mkdtempSync(path.join(os.tmpdir(), 'e2e-shared-apps-shutdown-'));
    const receipt = path.join(evidence, 'shutdown.json');
    onTestFinished(async () => {
      try {
        expect(await serving()).toBe(false);
        expect(existsSync(dir)).toBe(false);
        expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual({ projectExists: true });
      } finally {
        await stopProcesses();
        rmSync(dir, { recursive: true, force: true });
        rmSync(evidence, { recursive: true, force: true });
      }
    });
    const config = load({ app: {
      url,
      readyUrl: 'http://127.0.0.1:1/',
      command: shutdownCommand(`setTimeout(() => {
        fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ projectExists: fs.existsSync(${JSON.stringify(dir)}) }));
        process.exit(0);
      }, 100);`),
    } });
    void start(new SharedProcesses(), config);
    await expect.poll(serving, PROCESS_POLL).toBe(true);
  });

  it('cancels a queued acquire immediately while an earlier stop is draining, without calling start', async () => {
    const pool = new SharedProcesses({ waitForAbandonedStart: true });
    let releaseFirstStop!: () => void;
    const firstStopGate = new Promise<void>((resolve) => {
      releaseFirstStop = resolve;
    });
    const first = await pool.acquire('app:queued', async () => ({ stop: () => firstStopGate }), new AbortController().signal);
    const stoppingFirst = first.stop(() => undefined);

    let secondStartCalls = 0;
    const cancel = new AbortController();
    const second = pool.acquire(
      'app:queued',
      async () => {
        secondStartCalls += 1;
        return { stop: async () => undefined };
      },
      cancel.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    cancel.abort();

    const outcome = await Promise.race([
      second.then(() => 'resolved', (cause: { code?: string }) => `rejected:${cause.code ?? 'unknown'}`),
      new Promise<string>((resolve) => setTimeout(() => resolve('still-blocked'), 250)),
    ]);

    releaseFirstStop();
    await stoppingFirst;
    await second.catch(() => undefined);
    await pool.drained();

    expect(outcome).toBe('rejected:CANCELLED');
    expect(secondStartCalls).toBe(0);
  });

  it('waits for stop and never double-stops when abort fires in the microtask right as start resolves', async () => {
    const pool = new SharedProcesses({ waitForAbandonedStart: true });
    const cancel = new AbortController();
    let stopCalls = 0;
    let stopFinished = false;
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const held: AppProcesses = {
      async stop() {
        stopCalls += 1;
        if (stopCalls === 1) {
          await stopGate;
          stopFinished = true;
        }
      },
    };

    const pending = pool.acquire(
      'app:race',
      () => {
        queueMicrotask(() => cancel.abort());
        return held as unknown as Promise<AppProcesses>;
      },
      cancel.signal,
    );
    const releaseTimer = setTimeout(() => releaseStop(), 150);

    try {
      const proc = await pending;
      if (cancel.signal.aborted) {
        await proc.stop(() => undefined);
      }
    } catch {
      // Cancelled path waited for the abandoned stop.
    } finally {
      clearTimeout(releaseTimer);
      releaseStop();
    }

    expect(stopFinished).toBe(true);
    expect(stopCalls).toBe(1);
    await pool.drained();
  });

  it('stops a process whose start settled one microtask before the abort won the wait', async () => {
    const pool = new SharedProcesses({ waitForAbandonedStart: true });
    const cancel = new AbortController();
    let stopCalls = 0;
    let resolveStart!: (held: AppProcesses) => void;
    const startGate = new Promise<AppProcesses>((resolve) => {
      resolveStart = resolve;
    });
    const pending = pool.acquire('app:late-race', () => startGate, cancel.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Registered after the pool's own wait on the start, so the abort lands right after the start settled.
    void startGate.then(() => cancel.abort());
    resolveStart({
      async stop() {
        stopCalls += 1;
      },
    });

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(stopCalls).toBe(1);

    let freshStarts = 0;
    const fresh = await pool.acquire(
      'app:late-race',
      async () => {
        freshStarts += 1;
        return { stop: async () => undefined };
      },
      new AbortController().signal,
    );
    await fresh.stop(() => undefined);
    expect(freshStarts).toBe(1);
    expect(stopCalls).toBe(1);
  });

  it('clears settled abandoned starts from draining so ephemeral keys are not retained', async () => {
    const pool = new SharedProcesses({ waitForAbandonedStart: true });
    for (let index = 0; index < 3; index += 1) {
      const cancel = new AbortController();
      const pending = pool.acquire(
        `app:ephemeral-${index}`,
        async (scope) => {
          await new Promise<void>((resolve) => scope.addEventListener('abort', () => resolve(), { once: true }));
          return { stop: async () => undefined };
        },
        cancel.signal,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      cancel.abort();
      await pending.catch(() => undefined);
    }
    await pool.drained();
    const draining = Reflect.get(pool, 'draining') as Map<string, Promise<unknown>>;
    expect(draining.size).toBe(0);
  });
});
