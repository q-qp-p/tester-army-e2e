import inspector from 'node:inspector';
import type { CollectedTest } from '../../collect/collect.ts';
import type { ModuleRegistration } from '../../collect/registry.ts';
import type { TestTargetPair } from '../../collect/select.ts';
import { ConfigurationError, E2EError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import { abortError, cancelledError } from '@e2e-dev/core/lib/internal/time';
import { TargetExecutor, type TargetExecutorOptions } from '../execute.ts';
import { encodeResult, type StepProgress } from '../records.ts';
import type { HoldReads, StepHold } from '../step-hold.ts';
import type { HeldTestTools } from './held-test-tools.ts';
import { countsTowardFailureLimit, disappearedResult, pairKey } from '../units.ts';
import type { MainToWorker, RunUnitMessage, WorkerToMain } from './protocol.ts';

type LoadTests = (unit: RunUnitMessage, reusable: ModuleRegistration | undefined) => Promise<{
  readonly tests: ReadonlyMap<string, CollectedTest>;
  readonly registration: ModuleRegistration | undefined;
}>;

export interface TargetWorkerDeps extends Pick<TargetExecutorOptions,
  'config' | 'target' | 'sessionStore' | 'runId' | 'artifactsRoot' | 'rerunDir' | 'headed' | 'resource' |
  'reserveHost' | 'isolated' | 'debug' | 'inMemory' | 'servicesForTarget'> {
  readonly workerSlot: number;
  readonly loadTests: LoadTests;
  readonly holdSteps: boolean;
  readonly streamProgress?: boolean;
}

type CleanupErrorMessage = Extract<WorkerToMain, { type: 'cleanup-error' }>;

export interface TargetWorkerHost {
  emit(message: Exclude<WorkerToMain, CleanupErrorMessage>): boolean;
  emitCleanupError(message: CleanupErrorMessage): void | Promise<void>;
  fatal(cause: unknown): void;
  finished(): void;
}

type WorkerHold = HoldReads & {
  readonly release: (error: SerializedError | undefined) => void;
  readonly tools: HeldTestTools;
};

export class TargetWorker {
  private readonly interruptController = new AbortController();
  private readonly reuseController = new AbortController();
  private loadTests: LoadTests | undefined;
  private executor: TargetExecutor | undefined;
  private inFlight: { readonly testId: string; readonly agent: string; readonly repeat: number } | undefined;

  get pairInFlight(): { readonly testId: string; readonly agent: string; readonly repeat: number } | undefined {
    return this.inFlight;
  }
  private answersFailures = false;
  private unanswered = 0;
  private answered: (() => void) | undefined;
  private queue: Promise<void> = Promise.resolve();
  private shutdownOnce: Promise<void> | undefined;
  private readonly holds = new Map<string, WorkerHold>();
  private readonly sentAttempts = new Map<string, number>();

  private get firstHold(): WorkerHold | undefined {
    return this.holds.values().next().value;
  }

  constructor(
    private readonly host: TargetWorkerHost,
    private readonly bootstrap: () => Promise<TargetWorkerDeps>,
  ) {}

  start(): void {
    this.enqueue(async () => {
      const { loadTests, workerSlot, holdSteps, streamProgress = true, ...options } = await this.bootstrap();
      this.loadTests = loadTests;
      this.executor = new TargetExecutor({
        ...options,
        interruptSignal: this.interruptController.signal,
        hold: {
          ask: (step, signal, reads, tools) => this.holdStep(step, signal, reads, tools),
          steps: holdSteps,
        },
        beforePair: () => this.failuresAnswered(),
        onEvent: (event) => {
          if (event.type === 'notice') this.host.emit({ type: 'notice', message: event.message });
        },
        noticeLabel: `worker ${String(workerSlot)}`,
        onTargetNotice: (message) => this.host.emit({ type: 'notice', message, perTarget: true }),
        events: {
          onResult: (result) => {
            if (this.inFlight?.testId === result.test.id && this.inFlight.agent === result.agent && this.inFlight.repeat === result.repeat) {
              this.inFlight = undefined;
            }
            if (this.answersFailures && countsTowardFailureLimit(result.status)) this.unanswered += 1;
            const key = pairKey(result.test.id, result.agent, result.repeat);
            const sent = this.sentAttempts.get(key) ?? 0;
            this.sentAttempts.delete(key);
            const wire = encodeResult(result);
            if (result.serialGroupId === undefined && result.attempts.length > 0 && sent === result.attempts.length) {
              const { attempts: _attempts, ...withoutAttempts } = wire;
              this.host.emit({ type: 'result', result: withoutAttempts, attemptCount: sent });
            } else {
              this.host.emit({ type: 'result', result: wire });
            }
          },
          onSerialGroup: (group) => this.host.emit({ type: 'serial-group', group }),
          onAttemptStart: (pair, index) =>
            this.host.emit({ type: 'attempt-start', testId: pair.test.id, agent: pair.agent, repeat: pair.repeat, index }),
          onAttempt: (pair, attempt) => {
            const key = pairKey(pair.test.id, pair.agent, pair.repeat);
            const sent = this.host.emit({ type: 'attempt', testId: pair.test.id, agent: pair.agent, repeat: pair.repeat, attempt });
            if (sent) this.sentAttempts.set(key, (this.sentAttempts.get(key) ?? 0) + 1);
          },
          onSerialMember: (groupId, attempt, member) => this.host.emit({ type: 'serial-member', groupId, attempt, member }),
          onSerialAttempt: (groupId, attempt) => this.host.emit({ type: 'serial-attempt', groupId, attempt }),
          onPairStart: (pair) => {
            this.inFlight = { testId: pair.test.id, agent: pair.agent, repeat: pair.repeat };
            this.host.emit({
              type: 'pair-start',
              testId: pair.test.id,
              agent: pair.agent,
              repeat: pair.repeat,
              title: pair.test.titlePath.join(' > '),
              file: pair.test.file,
              serialId: pair.test.serialId,
            });
          },
          onAttemptDeadline: (pair, attempt) => {
            if (inspector.url() !== undefined) return;
            this.host.emit({
              type: 'attempt-deadline',
              testId: pair.test.id,
              agent: pair.agent,
              repeat: pair.repeat,
              attempt: attempt.index,
              attemptId: attempt.id,
              startedAt: attempt.startedAt,
              timeoutMs: attempt.timeoutMs,
              ...(attempt.remainingMs === undefined ? {} : { remainingMs: attempt.remainingMs }),
              graceMs: options.config.cleanupTimeout,
            });
          },
          onAttemptEnd: () => this.host.emit({ type: 'attempt-end' }),
          ...(streamProgress
            ? {
                onProgress: (pair: TestTargetPair, progress: StepProgress) =>
                  this.host.emit({ type: 'progress', testId: pair.test.id, agent: pair.agent, repeat: pair.repeat, progress }),
              }
            : {}),
          onWorkerFixtureError: (runError) => this.host.emitCleanupError({ type: 'cleanup-error', runError }),
          onRunAbort: (runError) => {
            this.interruptController.abort();
            this.host.emit({ type: 'run-abort', error: runError.error });
          },
        },
      });
      this.host.emit({ type: 'ready' });
    });
  }

  strayRejection(cause: unknown): boolean {
    return this.executor?.strayRejection(cause) ?? false;
  }

  handle(message: MainToWorker): void {
    switch (message.type) {
      case 'interrupt':
        this.interruptController.abort(message.skip);
        return;
      case 'run-unit':
        this.enqueue(() => this.runUnit(message));
        return;
      case 'shutdown':
        if (message.preserveResources !== true) this.reuseController.abort();
        this.enqueue(() => this.shutdown());
        return;
      case 'terminate':
        this.terminate();
        return;
      case 'ping':
        this.host.emit({ type: 'pong' });
        return;
      case 'step-release':
        this.holds.get(message.holdId)?.release(message.error);
        return;
      case 'continue':
        this.unanswered -= 1;
        if (this.unanswered === 0) this.answered?.();
        return;
      case 'step-attachment-request': {
        const { requestId, request } = message;

        const hold = request.kind === 'attach' ? this.holds.get(request.holdId) : this.firstHold;

        if (hold === undefined) {
          this.host.emit({
            type: 'step-attachment-reply',
            requestId,
            response: request.kind === 'detach'
              ? { kind: 'detach' }
              : {
                  kind: 'error',
                  error: {
                    category: 'configuration',
                    code: 'NO_SESSION',
                    message: 'the test resumed',
                  },
                },
          });
        } else {
          void hold.tools.request(requestId, request).then((response) => {
            this.host.emit({ type: 'step-attachment-reply', requestId, response });
          });
        }
        return;
      }
      case 'step-attachment-cancel':
        this.firstHold?.tools.cancel(message.requestId);
        return;
      case 'screen-request':
      case 'logs-request': {
        const { requestId, holdId } = message;
        const hold = this.holds.get(holdId);

        if (message.type === 'screen-request') {
          void Promise.resolve(hold?.readScreen()).then((screen) => {
            this.host.emit({ type: 'screen-reply', requestId, ...(screen === undefined ? {} : { screen }) });
          });
        } else {
          void Promise.resolve(hold?.readLogs()).then((logs) => {
            this.host.emit({ type: 'logs-reply', requestId, ...(logs === undefined ? {} : { logs }) });
          });
        }
        return;
      }
      default:
        message satisfies never;
    }
  }

  private holdStep(
    step: StepHold,
    signal: AbortSignal,
    reads: HoldReads,
    tools: HeldTestTools,
  ): Promise<void> {
    const holdId = uuidv7();
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError(signal, cancelledError));
        return;
      }

      const settle = (reason: Error): void => {
        this.holds.delete(holdId);
        signal.removeEventListener('abort', cancel);
        void tools.end(reason);
      };

      const cancel = (): void => {
        const reason = this.interruptController.signal.aborted ? 'the run was interrupted' : 'the test hold ended';
        settle(abortError(signal, () => new ConfigurationError('NO_SESSION', reason)));
        this.host.emit({ type: 'step-cancel', holdId });
        reject(abortError(signal, cancelledError));
      };

      this.holds.set(holdId, {
        release: (error) => {
          settle(new ConfigurationError('NO_SESSION', error === undefined ? 'the test resumed' : 'the test hold failed'));

          if (error === undefined) {
            resolve();
          } else {
            reject(new E2EError(error.category, error.code, error.message));
          }
        },
        ...reads,
        tools,
      });
      signal.addEventListener('abort', cancel, { once: true });

      this.host.emit({
        type: 'step-hold',
        holdId,
        attemptId: tools.attemptId,
        step,
        attachmentLabels: tools.attachmentLabels,
      });
    });
  }

  private failuresAnswered(): Promise<void> {
    const signal = this.interruptController.signal;
    if (this.unanswered === 0 || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.answered = undefined;
        signal.removeEventListener('abort', done);
        resolve();
      };
      this.answered = done;
      signal.addEventListener('abort', done, { once: true });
    });
  }

  private terminate(): void {
    this.reuseController.abort();
    this.interruptController.abort();
    this.shutdown().catch((cause: unknown) => {
      this.host.fatal(cause);
    });
  }

  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch((cause: unknown) => {
      this.host.fatal(cause);
    });
  }

  private async runUnit(message: RunUnitMessage): Promise<void> {
    const loadTests = this.loadTests;
    const executor = this.executor;
    if (loadTests === undefined || executor === undefined) {
      throw new Error('received a work unit before the worker finished starting');
    }
    this.answersFailures = message.answersFailures === true;
    const reusable = message.kind === 'file' ? executor.realms.takeReusable(message.file) : undefined;
    const { tests, registration } = await loadTests(message, reusable);
    const pairs: TestTargetPair[] = [];
    for (const wire of message.pairs) {
      const test = tests.get(wire.test.id);
      if (test) {
        pairs.push({ ...wire, test, target: executor.target, disposition: 'run', skip: undefined });
        continue;
      }
      executor.recordDisappeared(
        `test ${wire.test.id} disappeared before execution; registration must be deterministic`,
      );
      executor.emit(disappearedResult(wire, executor.target));
    }
    if (message.kind === 'setup') {
      for (const [index, pair] of pairs.entries()) {
        await executor.runSetupUnit(pair, index === 0 ? registration : undefined);
      }
    } else {
      await executor.runFileUnit(
        { file: message.file, absolutePath: message.absolutePath },
        pairs,
        registration,
        message.split === true,
      );
    }
    this.inFlight = undefined;
    this.host.emit({
      type: 'unit-done',
      unitId: message.unitId,
      runErrors: executor.runErrors.splice(0),
    });
  }

  private shutdown(): Promise<void> {
    this.shutdownOnce ??= this.disposeAndFinish();
    return this.shutdownOnce;
  }

  private async disposeAndFinish(): Promise<void> {
    const executor = this.executor;
    if (executor !== undefined) {
      await executor.dispose(this.reuseController.signal.aborted ? {} : { reuseSignal: this.reuseController.signal });
    }
    this.host.emit({
      type: 'shutdown-done',
      runErrors: executor === undefined ? [] : executor.runErrors.splice(0),
    });
    this.host.finished();
  }
}
