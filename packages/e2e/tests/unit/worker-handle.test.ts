import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { defineEngine, type Engine, type EngineDisposeOptions } from '@e2e-dev/core/lib/engine/index';
import { HostReservations } from '@e2e-dev/core/lib/run/reservations';
import { SessionStore } from '../../src/run/sessions.ts';
import type { CollectedTest } from '../../src/collect/collect.ts';
import { TargetWorker, type TargetWorkerHost } from '../../src/run/worker/session.ts';
import { childProcessSpawner } from '../../src/run/worker/handle.ts';
import { NO_SERVICES } from '../../src/run/services.ts';

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const PACKAGE_ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..');

const SEVER_CHANNEL = `const exit = process.exit.bind(process);
process.exit = () => undefined;
setTimeout(() => exit(0), 1000);
process.disconnect();
`;

const WORKER_LIFETIME_MS = 10_000;

describe('ChildProcessRunner', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-worker-handle-'));
  const preload = path.join(dir, 'sever-channel.mjs');
  writeFileSync(preload, SEVER_CHANNEL, 'utf8');

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('drops messages to a worker whose channel closed ahead of its process', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (cause: unknown): void => {
      uncaught.push(cause);
    };
    process.on('uncaughtException', onUncaught);
    try {
      const spawn = childProcessSpawner({
        configPath: path.join(dir, 'e2e.config.ts'),
        projectRoot: PACKAGE_ROOT,
        configDigest: 'none',
        cli: {},
        runId: 'run',
        output: dir,
        rerunDir: undefined,
        headed: false,
        sessionKeyBase64: '',
        debug: false,
        aiTrace: false,
        holdSteps: false,
        targetViews: new Map([['web', NO_SERVICES]]),
        env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` },
        resourceFor: () => undefined,
        reserveHost: new HostReservations().reserve,
      });
      let exit: string | undefined;
      const runner = spawn('web', 0, {
        onMessage: () => undefined,
        onExit: (detail) => {
          exit = detail;
        },
      });
      const deadline = Date.now() + WORKER_LIFETIME_MS;
      try {
        while (runner.alive && Date.now() < deadline) {
          runner.send({ type: 'interrupt' });
          runner.send({ type: 'terminate' });
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        if (runner.alive) runner.kill();
      }
      await runner.exit;
      expect(exit).toBe('code 0, signal null');
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    expect(uncaught).toEqual([]);
  });
});

const ARTIFACTS_ROOT = mkdtempSync(path.join(tmpdir(), 'e2e-worker-artifacts-'));

const BOOT_TEST: CollectedTest = {
  kind: 'test',
  title: 'boots',
  titlePath: ['boots'],
  declarationIndex: 0,
  options: {},
  sessions: [],
  tags: [],
  fn: () => undefined,
  names: ['app'],
  fixtures: [],
  group: undefined,
  mode: 'normal',
  source: undefined,
  file: 'tests/boot.e2e.ts',
  id: 'tests/boot.e2e.ts::boots',
  serialRoot: undefined,
  parallel: { declared: false, ordered: undefined, suiteHooks: false },
  serialId: undefined,
  selected: true,
  screenshotTitleShared: false,
};

async function bootedWorker(engine: Engine, host: Pick<TargetWorkerHost, 'fatal' | 'finished'> & { onShutdownDone?: () => void }): Promise<TargetWorker> {
  const ready = deferred();
  const unitDone = deferred();
  const config = resolveConfig({ targets: [{ name: 'fake', engine }], cache: 'off' }, { projectRoot: PACKAGE_ROOT, env: {} });
  const target = config.targets[0]!;
  const pair = {
    test: BOOT_TEST, agent: 'default', repeat: 0,
    options: {
      timeout: 30_000, retries: 0, platforms: undefined, targets: undefined, session: undefined, sessions: [],
      agents: ['default'], agentContext: undefined, skipReason: undefined, expectedFailure: undefined,
      serial: false, trace: undefined, video: undefined, failOnAppError: undefined,
    },
  } as const;
  const worker = new TargetWorker({
    ...host,
    emit: (message) => {
      if (message.type === 'ready') ready.resolve();
      else if (message.type === 'unit-done') unitDone.resolve();
      else if (message.type === 'shutdown-done') host.onShutdownDone?.();
      return true;
    },
    emitCleanupError: () => undefined,
  }, async () => ({
    config, target, sessionStore: SessionStore.create('run', tmpdir()),
    runId: 'run', artifactsRoot: ARTIFACTS_ROOT, rerunDir: undefined, headed: false, workerSlot: 0,
    isolated: true, holdSteps: false, servicesForTarget: () => ({}), reserveHost: new HostReservations().reserve,
    loadTests: async () => ({ tests: new Map([[BOOT_TEST.id, BOOT_TEST]]), registration: { tests: [BOOT_TEST], hooks: [] } }),
  }));
  worker.start();
  await ready.promise;
  worker.handle({
    type: 'run-unit', unitId: 'boot', kind: 'file', file: BOOT_TEST.file,
    absolutePath: path.join(PACKAGE_ROOT, BOOT_TEST.file), pairs: [pair],
  });
  await unitDone.promise;
  return worker;
}

function disposingEngine(dispose: (options: EngineDisposeOptions) => Promise<void>): Engine {
  return defineEngine({
    platform: 'ios',
    name: 'cleanup', version: '1.0.0', appIdentity: () => 'cleanup',
    start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: dispose }),
  });
}

describe('TargetWorker disposal', () => {
  afterAll(() => {
    rmSync(ARTIFACTS_ROOT, { recursive: true, force: true });
  });

  it.each(['terminate', 'shutdown'] as const)('keeps a started reusable disposal on %s and disposes once', async (escalation) => {
    const disposing = deferred();
    const finishDisposal = deferred();
    const finished = deferred();
    const events: string[] = [];
    const engine = disposingEngine(async (options) => {
      events.push(options.reuseSignal !== undefined && !options.reuseSignal.aborted ? 'dispose-reusable' : 'dispose-final');
      disposing.resolve();
      await finishDisposal.promise;
      events.push('disposed');
    });
    const worker = await bootedWorker(engine, {
      fatal: (cause) => { throw cause; },
      finished: () => { events.push('finished'); finished.resolve(); },
      onShutdownDone: () => events.push('shutdown-done'),
    });
    worker.handle({ type: 'shutdown', preserveResources: true });
    await disposing.promise;
    try {
      expect(events).toEqual(['dispose-reusable']);
      worker.handle({ type: escalation });
      worker.handle({ type: 'terminate' });
    } finally {
      finishDisposal.resolve();
      await finished.promise;
    }
    expect(events).toEqual(['dispose-reusable', 'disposed', 'shutdown-done', 'finished']);
  });

  it.each([
    { messages: [{ type: 'shutdown' }] as const },
    { messages: [{ type: 'shutdown', preserveResources: true }, { type: 'shutdown' }] as const },
  ])('defaults to final cleanup and revokes reuse before queued disposal starts %#', async ({ messages }) => {
    const finished = deferred();
    const events: string[] = [];
    const engine = disposingEngine(async (options) => {
      events.push(options.reuseSignal !== undefined && !options.reuseSignal.aborted ? 'reusable' : 'final');
    });
    const worker = await bootedWorker(engine, {
      fatal: (cause) => { throw cause; }, finished: () => finished.resolve(),
    });
    for (const message of messages) worker.handle(message);
    await finished.promise;
    expect(events).toEqual(['final']);
  });
});
