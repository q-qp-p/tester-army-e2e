import type { ModuleRegistration } from '../collect/registry.ts';
import type { Selection } from '../collect/select.ts';
import type { ResolvedConfig } from '../config/project.ts';
import { isAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { classifyError, ConfigurationError, serializeError } from '@e2e-dev/core/lib/internal/errors';
import type { DebugTrace } from '@e2e-dev/core/lib/internal/debug';
import type { InMemoryAttempts } from './execute.ts';
import type { SessionStore } from './sessions.ts';
import type { SpawnUnitRunner, UnitRunner, UnitRunnerEvents } from './unit-runner.ts';
import { serviceCopies } from './services.ts';
import type { MainToWorker } from './worker/protocol.ts';
import type { ChildProcessSpawnOptions } from './worker/handle.ts';
import { outputLayout } from './output.ts';
import { TargetWorker, type TargetWorkerDeps } from './worker/session.ts';

export interface InProcessRunnerOptions extends Pick<ChildProcessSpawnOptions,
  'runId' | 'rerunDir' | 'headed' | 'holdSteps' | 'streamProgress' | 'reserveHost' | 'resourceFor' | 'targetViews'> {
  readonly config: ResolvedConfig;
  readonly selection: Selection;
  readonly inMemory?: (InMemoryAttempts & { readonly registration: ModuleRegistration }) | undefined;
  readonly sessionStore: SessionStore;
  readonly debug: DebugTrace;
}

class InProcessRunner implements UnitRunner {
  readonly exit: Promise<void>;
  private readonly worker: TargetWorker;
  private readonly finish: () => void;
  private exited = false;
  private closing = false;
  private crashed = false;
  private readonly onRejection = (cause: unknown): void => {
    if (isAbandonedRejection(cause)) return;
    if (!this.worker.strayRejection(cause)) this.fail(cause);
  };
  private readonly onException = (cause: unknown): void => this.fail(cause);

  constructor(
    private readonly targetName: string,
    private readonly workerSlot: number,
    private readonly events: UnitRunnerEvents,
    private readonly options: InProcessRunnerOptions,
  ) {
    let finish = (): void => undefined;
    this.exit = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.finish = finish;
    this.worker = new TargetWorker(
      {
        emit: (message) => {
          if (this.exited || (this.crashed && message.type !== 'shutdown-done')) return false;
          this.events.onMessage(message);
          return true;
        },
        emitCleanupError: (message) => {
          if (!this.exited) this.events.onMessage(message);
        },
        fatal: (cause) => this.fail(cause),
        finished: () => this.end('shut down'),
      },
      () => this.bootstrap(),
    );
    this.catchStrays();
    this.worker.start();
  }

  get alive(): boolean {
    return !this.exited;
  }

  send(message: MainToWorker): void {
    if (this.exited) return;
    if (this.closing && message.type === 'run-unit') return;
    if (message.type === 'terminate') {
      this.close();
      return;
    }
    this.worker.handle(message);
  }

  kill(): void {
    this.close();
  }

  private catchStrays(): void {
    process.on('unhandledRejection', this.onRejection);
    process.on('uncaughtException', this.onException);
  }

  private fail(cause: unknown): void {
    if (this.exited || this.crashed) return;
    this.events.onMessage({ type: 'fatal', error: serializeError(classifyError(cause)) });
    this.crashed = true;
    this.worker.handle({ type: 'interrupt' });
    this.close();
  }

  private close(): void {
    if (this.exited) return;
    this.closing = true;
    this.worker.handle({ type: 'shutdown' });
  }

  private end(detail: string): void {
    if (this.exited) return;
    this.exited = true;
    process.off('unhandledRejection', this.onRejection);
    process.off('uncaughtException', this.onException);
    this.events.onExit(detail);
    this.finish();
  }

  private async bootstrap(): Promise<TargetWorkerDeps> {
    const { config } = this.options;
    const target = config.targets.find((candidate) => candidate.name === this.targetName);
    if (target === undefined) {
      throw new ConfigurationError('UNKNOWN_TARGET', `unknown target "${this.targetName}"`);
    }
    const selected = this.options.selection.perTarget.find((entry) => entry.target.name === target.name);
    const tests = new Map(selected?.pairs.map(({ test }) => [test.id, test]));
    const { inMemory } = this.options;
    return {
      config,
      target,
      sessionStore: this.options.sessionStore,
      runId: this.options.runId,
      artifactsRoot: outputLayout(config.output).results,
      rerunDir: this.options.rerunDir,
      headed: this.options.headed,
      workerSlot: this.workerSlot,
      resource: this.options.resourceFor(this.targetName, this.workerSlot),
      reserveHost: this.options.reserveHost,
      isolated: false,
      debug: this.options.debug,
      holdSteps: this.options.holdSteps,
      ...(this.options.streamProgress === undefined ? {} : { streamProgress: this.options.streamProgress }),
      inMemory,
      servicesForTarget: serviceCopies((name) => this.options.targetViews.get(name)),
      loadTests: async (unit, reusable) => ({
        tests, registration: inMemory?.file === unit.file ? inMemory.registration : reusable,
      }),
    };
  }
}

export function inProcessSpawner(options: InProcessRunnerOptions): SpawnUnitRunner {
  return (targetName, workerSlot, events) => new InProcessRunner(targetName, workerSlot, events, options);
}
