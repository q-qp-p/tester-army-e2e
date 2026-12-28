import { collectFromRegistration, type CollectedTest } from '../../collect/collect.ts';
import { collectFile } from '../../collect/collect-file.ts';
import type { ModuleRegistration } from '../../collect/registry.ts';
import { loadConfigModule } from '../../config/load.ts';
import { resolveProjectConfig } from '../../config/project.ts';
import { setSecretRegistry } from '@e2e-dev/core/lib/secrets';
import { aiTraceOptions, type AiTraceRecorder, loadAiTraceSdk } from '../ai-trace.ts';
import { DebugTrace } from '@e2e-dev/core/lib/internal/debug';
import { classifyError, ConfigurationError, serializeError } from '@e2e-dev/core/lib/internal/errors';
import { StreamRedactor } from '@e2e-dev/core/lib/internal/redact';
import { ConfigLoadHold, writtenChunk } from '../process-output.ts';
import { processSecrets, staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import type { HostAvailability, ReserveHost } from '@e2e-dev/core/lib/run/reservations';
import { SessionStore } from '../sessions.ts';
import { outputLayout } from '../output.ts';
import { serviceCopies, type ServiceReply } from '../services.ts';
import type {
  ChildProcessInbound,
  ChildProcessOutbound,
  OutputMessage,
  RunUnitMessage,
  WorkerBootstrap,
  WorkerToMain,
} from './protocol.ts';
import { inHeldTestToolCall } from './held-test-tool-scope.ts';
import { TargetWorker, type TargetWorkerDeps } from './session.ts';
import { isAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { claimRunCodeStray } from '../../session-tools/code-strays.ts';

const configLoad = new ConfigLoadHold();

const FLUSH_GRACE_MS = 2_000;

let pendingSends = 0;
const flushWaiters: (() => void)[] = [];

function onSent(): void {
  pendingSends -= 1;
  if (pendingSends === 0 && flushWaiters.length > 0) {
    for (const resolve of flushWaiters.splice(0)) resolve();
  }
}

function sendAsync(message: ChildProcessOutbound): boolean {
  if (process.send === undefined || !process.connected) return false;
  pendingSends += 1;
  try {
    process.send(message, undefined, undefined, onSent);
    return true;
  } catch {
    onSent();
    return false;
  }
}

function send(message: ChildProcessOutbound): Promise<void> {
  if (process.send === undefined || !process.connected) return Promise.resolve();
  return new Promise<void>((resolve) => {
    pendingSends += 1;
    const done = (): void => {
      onSent();
      resolve();
    };
    try {
      process.send!(message, undefined, undefined, done);
    } catch {
      done();
    }
  });
}

function flushOutbox(): Promise<void> {
  return pendingSends === 0 ? Promise.resolve() : new Promise<void>((resolve) => flushWaiters.push(resolve));
}

const OUTPUT_HIGH_WATER = 64;

function exitAfterFlush(code: 0 | 1): void {
  const exit = (): void => process.exit(code);
  setTimeout(exit, FLUSH_GRACE_MS).unref();
  void flushOutbox().then(exit);
}

function captureOutput(pairInFlight: () => OutputMessage['pair']): () => void {
  const flushes: (() => void)[] = [];
  for (const [stream, name] of [
    [process.stdout, 'stdout'],
    [process.stderr, 'stderr'],
  ] as const) {
    type Done = (error?: Error | null) => void;
    const redactor = new StreamRedactor(processSecrets);
    let heldFor: OutputMessage['pair'] = undefined;
    let pending = 0;
    let needsDrain = false;
    const output = (text: string, pair: OutputMessage['pair']): Promise<void> =>
      text === '' ? Promise.resolve() : send({ type: 'output', pair, stream: name, text });
    flushes.push(() => void output(redactor.flush(), heldFor));
    const write = (written: string | Uint8Array, encoding?: BufferEncoding | Done, callback?: Done): boolean => {
      const done = typeof encoding === 'function' ? encoding : callback;

      if (inHeldTestToolCall()) {
        if (done !== undefined) {
          process.nextTick(done);
        }

        return true;
      }

      const chunk = writtenChunk(written, encoding);
      if (configLoad.hold(name, chunk)) {
        if (done !== undefined) process.nextTick(done);
        return true;
      }
      const pair = pairInFlight();
      pending += 1;
      void output(redactor.push(chunk), pair).then(() => {
        pending -= 1;
        if (done !== undefined) done();
        if (needsDrain && pending < OUTPUT_HIGH_WATER) {
          needsDrain = false;
          stream.emit('drain');
        }
      });
      heldFor = pair;
      if (pending < OUTPUT_HIGH_WATER) return true;
      needsDrain = true;
      return false;
    };
    stream.write = write;
  }
  return () => {
    for (const flush of flushes) flush();
  };
}

const serviceCalls = new Map<string, (reply: ServiceReply) => void>();
let serviceCallCount = 0;

const waiting = new Map<number, (held: HostAvailability) => void>();
let nextHost = 0;

const reserveHost: ReserveHost = (engine, target) => {
  const id = ++nextHost;
  const ready = new Promise<HostAvailability>((resolve) => waiting.set(id, resolve));
  sendAsync({ type: 'reserve-host', id, engine, target });
  return {
    ready,
    commit: (allocation) => sendAsync({ type: 'commit-host', id, allocation }),
    release: () => {
      waiting.delete(id);
      sendAsync({ type: 'release-host', id });
    },
  };
};

function fatal(cause: unknown): void {
  sendAsync({ type: 'fatal', error: serializeError(classifyError(cause)) });
  exitAfterFlush(1);
}

async function bootstrap(
  message: WorkerBootstrap,
  debug: DebugTrace,
): Promise<TargetWorkerDeps> {
  const { config, target } = await configLoad.during(
    async () => {
      const raw = await loadConfigModule(message.configPath);
      const resolved = resolveProjectConfig(raw, {
        projectRoot: message.projectRoot,
        configPath: message.configPath,
        runnerOutput: message.output,
        env: process.env,
        cli: message.cli,
      });
      if (resolved.configDigest !== message.configDigest) {
        throw new ConfigurationError(
          'CONFIG_NOT_DETERMINISTIC',
          'worker resolved a different config digest than the runner; config must be deterministic',
        );
      }
      const named = resolved.targets.find((candidate) => candidate.name === message.targetName);
      if (named === undefined) {
        throw new ConfigurationError('UNKNOWN_TARGET', `unknown target "${message.targetName}"`);
      }
      setSecretRegistry(resolved);
      return { config: resolved, target: named };
    },
    (stream, chunk) => process[stream].write(chunk),
    (line) => process.stderr.write(`e2e: [warning] ${line}\n`),
  );

  let collectCounter = 0;
  const importUnit = (unit: RunUnitMessage): Promise<ModuleRegistration> => {
    collectCounter += 1;
    return collectFile(unit.absolutePath, `worker-collect-${collectCounter}`, staticSecretLedger(config.allSecrets).redact, undefined, config);
  };
  const testsById = new WeakMap<ModuleRegistration, ReadonlyMap<string, CollectedTest>>();
  const loadTests: TargetWorkerDeps['loadTests'] = async (unit, reusable) => {
    const registration = reusable ?? (await importUnit(unit));
    let byId = testsById.get(registration);
    if (byId === undefined) {
      const collected = collectFromRegistration(config.projectRoot, unit.absolutePath, registration);
      testsById.set(registration, (byId = new Map(collected.tests.map((test) => [test.id, test]))));
    }
    return { tests: byId, registration };
  };

  const servicesForTarget = serviceCopies((name) => {
    const wire = message.services[name];
    if (!wire || !Object.hasOwn(message.services, name)) return undefined;
    return {
      wire,
      call: (call, args) => {
        const requestId = String(++serviceCallCount);
        const reply = new Promise<ServiceReply>((resolve) => serviceCalls.set(requestId, resolve));
        sendAsync({ type: 'service-call', requestId, target: name, call, args });
        return reply;
      },
    };
  });

  const layout = outputLayout(config.output);
  return {
    config,
    target,
    sessionStore: SessionStore.forWorker(message.runId, layout.sessions, Buffer.from(message.sessionKeyBase64, 'base64')),
    runId: message.runId,
    artifactsRoot: layout.results,
    rerunDir: message.rerunDir,
    headed: message.headed,
    workerSlot: message.workerSlot,
    resource: message.resource,
    reserveHost,
    isolated: true,
    loadTests,
    debug,
    holdSteps: message.holdSteps,
    ...(message.streamProgress === undefined ? {} : { streamProgress: message.streamProgress }),
    servicesForTarget,
  };
}

export function startWorkerProcess(bufferedMessages: readonly ChildProcessInbound[]): void {
  const fromRunCode = (cause: unknown): boolean => claimRunCodeStray(cause, (message) => void process.stderr.write(`e2e: [warning] ${message}\n`));
  process.on('uncaughtException', (cause) => {
    if (!fromRunCode(cause)) fatal(cause);
  });
  process.on('unhandledRejection', (cause) => {
    if (isAbandonedRejection(cause)) return;
    if (fromRunCode(cause)) return;
    if (worker?.strayRejection(cause) !== true) fatal(cause);
  });

  let worker: TargetWorker | undefined;
  const flushOutput = captureOutput(() => worker?.pairInFlight);

  const disconnected = new Promise<void>((resolve) => {
    process.once('disconnect', () => {
      resolve();
      if (worker === undefined) process.exit(1);
      else worker.handle({ type: 'terminate' });
    });
  });

  const onMessage = (message: ChildProcessInbound): void => {
    if (message.type === 'bootstrap') {
      const debug = new DebugTrace(message.bootstrap.debug);
      let aiTrace: AiTraceRecorder | undefined;
      const emit = (outbound: Exclude<WorkerToMain, { type: 'cleanup-error' }>): boolean => {
        if (
          outbound.type === 'pair-start' ||
          outbound.type === 'result' ||
          outbound.type === 'unit-done' ||
          outbound.type === 'shutdown-done'
        ) {
          flushOutput();
        }
        if (outbound.type !== 'unit-done' && outbound.type !== 'shutdown-done') {
          return sendAsync(outbound);
        }
        return sendAsync({
          ...outbound,
          ...(debug.enabled ? { debug: debug.drain() } : {}),
          ...(aiTrace === undefined
            ? {}
            : { aiTrace: aiTrace.drain({ all: outbound.type === 'shutdown-done' }) }),
        });
      };
      worker = new TargetWorker(
        {
          emit,
          emitCleanupError: (outbound) => Promise.race([send(outbound), disconnected]),
          fatal,
          finished: () => exitAfterFlush(0),
        },
        async () => {
          if (message.bootstrap.aiTrace) {
            const { registerWorkerAiTrace } = await loadAiTraceSdk();
            aiTrace = registerWorkerAiTrace(aiTraceOptions);
          }
          return bootstrap(message.bootstrap, debug);
        },
      );
      worker.start();
      return;
    }

    if (message.type === 'host-ready') {
      waiting.get(message.id)?.(message.held);
      waiting.delete(message.id);
      return;
    }

    if (message.type === 'service-reply') {
      serviceCalls.get(message.requestId)?.(message.reply);
      serviceCalls.delete(message.requestId);

      return;
    }

    worker?.handle(message);
  };

  process.on('message', onMessage);
  for (const buffered of bufferedMessages) onMessage(buffered);
}
