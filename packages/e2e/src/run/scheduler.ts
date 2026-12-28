import { testIdentity } from '../collect/collect.ts';
import { consumedSessions, type TestTargetPair } from '../collect/select.ts';
import type { SkipInfo } from './records.ts';
import type { ResolvedTarget } from '../config/project.ts';
import type { AiTraceSnapshot } from '@e2e-dev/otel';
import type { DebugSnapshot } from '@e2e-dev/core/lib/internal/debug';
import {
  classifyError,
  InfrastructureError,
  type SerializedError,
  TestError,
  TestTimeoutError,
  serializeError,
} from '@e2e-dev/core/lib/internal/errors';
import { timestamp, uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import { MAX_TIMER_MS } from '@e2e-dev/core/lib/internal/time';
import type { AttemptRecord, ResultRecord, RunError, SerialGroupRecord } from './records.ts';
import { retryVerdict } from './retry.ts';
import { memberResults, SerialGroupProgress, serialGroupId } from './serial.ts';
import type { HeldStep, HoldReads, StepHold, StepHoldContext } from './step-hold.ts';
import { StepAttachmentRelay } from './step-attachment-relay.ts';
import type { StepProgress } from './records.ts';
import type { SpawnUnitRunner, UnitRunner } from './unit-runner.ts';
import {
  INTERRUPTED_BEFORE_START,
  countsTowardFailureLimit,
  failureLimitSkip,
  nonRunResult,
  pairResult,
  setupFailedSkip,
  timeLimitSkip,
  unstartedResult,
  type TargetWorkPlan,
  type TimeLimit,
  type WorkUnit,
  pairKey,
} from './units.ts';
import {
  type AttemptDeadlineMessage,
  type HoldRequestMessage,
  type OutputMessage,
  type PairStart,
  type StepHoldMessage,
  type WirePair,
  type WorkerToMain,
  decodeResult,
} from './worker/protocol.ts';

type HoldReply = Extract<WorkerToMain, { type: 'screen-reply' | 'logs-reply' }>;
type PendingHoldReply = {
  readonly holdId: string;
  readonly resolve: (reply: HoldReply | undefined) => void;
};

interface PairIdentity {
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
}

export interface SchedulerEvents {
  onResult(result: ResultRecord): void;
  onSerialGroup(group: SerialGroupRecord): void;
  onRunError(error: RunError): void;
  onRunAbort(error: RunError): void;
  onFailureLimit?(failures: number, limit: number): void;
  onTimeLimit?(): void;
  onHoldChange?(heldMs: number, heldSince: number | null): void;
  onTestStart?(start: PairStart, targetName: string): void;
  onAttemptStarted?(pair: PairIdentity, index: number, targetName: string): void;
  onAttemptFinished?(pair: PairIdentity, attempt: AttemptRecord, targetName: string): void;
  onProgress?(pair: PairIdentity, targetName: string, progress: StepProgress): void;
  onOutput?(output: Omit<OutputMessage, 'type'>, targetName: string): void;
  onNotice?(message: string, targetName: string): void;
  onDebug?(snapshot: DebugSnapshot): void;
  onAiTrace?(snapshot: AiTraceSnapshot): void;
  onActiveWorkers?(active: number): void;
}

export interface RunUnitsOptions {
  readonly plans: readonly TargetWorkPlan[];
  readonly workers: number;
  readonly maxFailures?: number;
  readonly timeLimit?: TimeLimit;
  readonly interruptGraceMs: number;
  readonly interruptSignal: AbortSignal;
  readonly externalInterruptSignal?: AbortSignal | undefined;
  readonly forceSignal: AbortSignal;
  readonly forceGraceMs: number;
  readonly spawn: SpawnUnitRunner;
  readonly events: SchedulerEvents;
  readonly beforeFirstUnit?: () => Promise<boolean>;
  readonly beforeStep?: ((step: HeldStep, context: Omit<StepHoldContext, 'show'>) => Promise<void>) | undefined;
  readonly subscribeTargetFailures?: (receive: (failure: TargetFailure) => void) => () => void;
}

export interface TargetFailure {
  readonly targetNames: readonly string[];
  readonly error: SerializedError;
}

const MAX_INIT_FAILURES = 2;

const WORKER_START_FAILED: SkipInfo = {
  cause: 'infrastructure-unavailable',
  reason: 'worker process failed to start',
};

const MIN_PING_REPLY_MS = 5_000;

function isInterruptSignal(signal: NodeJS.Signals | null): boolean {
  return signal === 'SIGINT' || signal === 'SIGTERM' || signal === 'SIGHUP';
}

export async function runUnits(options: RunUnitsOptions): Promise<ReadonlySet<string>> {
  return new Scheduler(options).run();
}

interface TargetUnavailable {
  readonly kind: 'worker-start' | 'app-exit';
  readonly skip: SkipInfo;
}

interface TargetState {
  readonly target: ResolvedTarget;
  readonly workers: number | undefined;
  readonly setupQueue: WorkUnit[];
  readonly fileQueue: WorkUnit[];
  readonly failedSessions: Map<string, string>;
  initFailures: number;
  unavailable: TargetUnavailable | undefined;
  readonly notices: Set<string>;
}

interface PairAttempts {
  readonly finished: AttemptRecord[];
  running: number | undefined;
}

function finishedResult(pair: TestTargetPair, attempts: AttemptRecord[]): ResultRecord {
  const last = attempts.at(-1);
  return pairResult(pair, {
    status: retryVerdict(attempts),
    selected: true,
    attempts,
    ...(last?.status === 'skipped' ? { skip: last.skip } : {}),
  });
}

interface WatchedAttempt {
  readonly pair: string;
  readonly index: number;
  readonly id: string;
  readonly startedAt: string;
  readonly timeoutMs: number;
}

class SchedulerWorker {
  readonly runner: UnitRunner;
  state: 'starting' | 'idle' | 'busy' | 'retired' = 'starting';
  queued: WorkUnit | undefined;
  unit: WorkUnit | undefined;
  readonly reported = new Set<string>();
  inFlightPair: string | undefined;
  readonly attempts = new Map<string, PairAttempts>();
  readonly serialGroups = new Map<string, SerialGroupProgress>();
  readonly deliveredGroups = new Map<string, SerialGroupRecord>();
  sawFailure = false;
  becameReady = false;
  terminated = false;
  killed = false;
  brokeProtocol = false;
  hung: WatchedAttempt | undefined;
  private killTimer: NodeJS.Timeout | undefined;
  private unitGrace = false;
  private watched: WatchedAttempt | undefined;
  private watchTimer: NodeJS.Timeout | undefined;
  private awaitingPong = false;

  constructor(
    readonly targetName: string,
    readonly workerSlot: number,
    spawn: SpawnUnitRunner,
    onMessage: (worker: SchedulerWorker, message: WorkerToMain) => void,
    onExit: (worker: SchedulerWorker, detail: string, signal: NodeJS.Signals | null, active: WatchedAttempt | undefined) => void,
  ) {
    this.runner = spawn(targetName, workerSlot, {
      onMessage: (message) => onMessage(this, message),
      onExit: (detail, signal) => {
        this.clearKillTimer();
        const active = this.watched;
        this.unwatch();
        onExit(this, detail, signal ?? null, active);
      },
    });
  }

  dispatch(unit: WorkUnit, answersFailures: boolean): void {
    this.state = 'busy';
    this.unit = unit;
    this.reported.clear();
    this.attempts.clear();
    this.serialGroups.clear();
    this.deliveredGroups.clear();
    this.inFlightPair = undefined;
    this.sawFailure = false;
    const pairs: WirePair[] = unit.pairs.map((pair) => ({
      test: testIdentity(pair.test),
      agent: pair.agent,
      repeat: pair.repeat,
      options: pair.options,
    }));
    this.runner.send({
      type: 'run-unit',
      unitId: unit.id,
      kind: unit.kind,
      file: unit.file,
      absolutePath: unit.absolutePath,
      pairs,
      ...(unit.split ? { split: true as const } : {}),
      ...(answersFailures ? { answersFailures: true as const } : {}),
    });
  }

  shutdown(graceMs: number, preserveResources: boolean): void {
    this.runner.send({ type: 'shutdown', ...(preserveResources ? { preserveResources: true } : {}) });
    this.killAfter(graceMs);
  }

  terminate(graceMs: number): void {
    this.terminated = true;
    this.runner.send({ type: 'terminate' });
    this.clearKillTimer();
    this.killAfter(graceMs);
  }

  private killAfter(graceMs: number): void {
    if (this.killTimer !== undefined || !this.runner.alive) return;
    this.killTimer = setTimeout(() => {
      this.killed = true;
      this.runner.kill();
    }, Math.min(graceMs, MAX_TIMER_MS));
    this.killTimer.unref();
  }

  graceUnit(graceMs: number): void {
    if (this.killTimer !== undefined) return;
    this.killAfter(graceMs);
    this.unitGrace = this.killTimer !== undefined;
  }

  endUnitGrace(): void {
    if (this.unitGrace) this.clearKillTimer();
  }

  pairAttempts(key: string): PairAttempts {
    let attempts = this.attempts.get(key);
    if (attempts === undefined) {
      attempts = { finished: [], running: undefined };
      this.attempts.set(key, attempts);
    }
    return attempts;
  }

  serialGroup(groupId: string): SerialGroupProgress {
    let progress = this.serialGroups.get(groupId);
    if (progress === undefined) {
      progress = new SerialGroupProgress();
      this.serialGroups.set(groupId, progress);
    }
    return progress;
  }

  private clearKillTimer(): void {
    this.unitGrace = false;
    if (this.killTimer === undefined) return;
    clearTimeout(this.killTimer);
    this.killTimer = undefined;
  }

  watch(message: AttemptDeadlineMessage): void {
    this.unwatch();
    this.watched = {
      pair: pairKey(message.testId, message.agent, message.repeat),
      index: message.attempt,
      id: message.attemptId,
      startedAt: message.startedAt,
      timeoutMs: message.timeoutMs,
    };
    const check = (): void => {
      if (this.watched === undefined || !this.runner.alive) return;
      if (this.awaitingPong) {
        this.hung = this.watched;
        this.killed = true;
        this.runner.kill();
        return;
      }
      this.awaitingPong = true;
      this.watchAfter(Math.max(message.graceMs, MIN_PING_REPLY_MS), check);
      this.runner.send({ type: 'ping' });
    };
    this.watchAfter(message.remainingMs ?? message.timeoutMs, check);
  }

  pong(): void {
    this.awaitingPong = false;
  }

  unwatch(): void {
    if (this.watchTimer !== undefined) clearTimeout(this.watchTimer);
    this.watchTimer = undefined;
    this.watched = undefined;
    this.awaitingPong = false;
  }

  private watchAfter(delayMs: number, check: () => void): void {
    this.watchTimer = setTimeout(check, delayMs);
    this.watchTimer.unref();
  }
}

type SchedulerHold = {
  readonly worker: SchedulerWorker;
  readonly controller: AbortController;
};

class Scheduler {
  private readonly targets = new Map<string, TargetState>();
  private readonly workers: SchedulerWorker[] = [];
  private wake: (() => void) | undefined;
  private interruptBroadcast = false;
  private forceBroadcast = false;
  private failures = 0;
  private stopSkip: SkipInfo | undefined;
  private signalledWave: Set<SchedulerWorker> | undefined;
  private readonly holds = new Map<string, SchedulerHold>();

  private readonly attachments = new StepAttachmentRelay(() => this.interrupting);

  private readonly holdReplies = new Map<string, PendingHoldReply>();
  private timeLimitDue = 0;
  private timeLimitTimer: NodeJS.Timeout | undefined;
  private timeLimitHeldSince: number | undefined;
  private heldSince: number | undefined;
  private heldMs = 0;

  constructor(private readonly options: RunUnitsOptions) {}

  private get interrupting(): boolean {
    return this.options.interruptSignal.aborted || this.stopSkip !== undefined;
  }

  private report(result: ResultRecord): boolean {
    this.options.events.onResult(result);
    if (!countsTowardFailureLimit(result.status)) return false;
    this.failures += 1;
    const limit = this.options.maxFailures;
    if (limit !== undefined && this.stopSkip === undefined && this.failures >= limit) {
      this.stopEarly(failureLimitSkip(this.failures, limit));
      this.options.events.onFailureLimit?.(this.failures, limit);
    }
    return !this.interrupting;
  }

  private timeUp(limit: TimeLimit): void {
    if (this.interrupting) return;
    const skip = timeLimitSkip(limit);
    this.stopEarly(skip);
    const error = new TestError('RUN_TIMEOUT', `${skip.reason}: the running tests end as interrupted, the rest are skipped`);
    this.options.events.onRunError({ error: serializeError(error) });
    this.options.events.onTimeLimit?.();
  }

  private stopEarly(skip: SkipInfo): void {
    this.stopSkip = skip;
    for (const state of this.targets.values()) this.skipQueues(state, skip);
    this.wakeUp();
  }

  private get answersFailures(): boolean {
    return this.options.maxFailures !== undefined;
  }

  private skipQueues(state: TargetState, skip: SkipInfo): void {
    const units = [...state.setupQueue, ...state.fileQueue];
    state.setupQueue.length = 0;
    state.fileQueue.length = 0;
    for (const unit of units) {
      for (const pair of unit.pairs) this.report(unstartedResult(pair, skip));
    }
  }

  async run(): Promise<ReadonlySet<string>> {
    for (const plan of this.options.plans) {
      this.targets.set(plan.target.name, {
        target: plan.target,
        workers: plan.workers,
        setupQueue: [...plan.setupUnits],
        fileQueue: [...plan.fileUnits],
        failedSessions: new Map(),
        initFailures: 0,
        unavailable: undefined,
        notices: new Set(),
      });
      for (const pair of plan.immediate) this.report(nonRunResult(pair));
    }

    const onInterrupt = (): void => this.wakeUp();
    this.options.interruptSignal.addEventListener('abort', onInterrupt, { once: true });
    this.options.forceSignal.addEventListener('abort', onInterrupt, { once: true });
    const limit = this.options.timeLimit;
    if (limit !== undefined) {
      this.timeLimitDue = Date.now() + limit.ms;
      this.checkTimeLimit(limit);
    }
    let unsubscribe: (() => void) | undefined;
    let beforeFirstUnit = this.options.beforeFirstUnit;
    try {
      unsubscribe = this.options.subscribeTargetFailures?.((failure) => this.appExited(failure));
      for (;;) {
        this.broadcastInterrupt();
        this.broadcastForce();
        if (beforeFirstUnit && this.workers.some((worker) => worker.state === 'idle' && worker.queued !== undefined)) {
          if (!(await beforeFirstUnit())) break;
          beforeFirstUnit = undefined;
          continue;
        }
        this.dispatch();
        if (this.isDone()) break;
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
    } finally {
      unsubscribe?.();
      clearTimeout(this.timeLimitTimer);
      this.timeLimitDue = 0;
      this.options.interruptSignal.removeEventListener('abort', onInterrupt);
      this.options.forceSignal.removeEventListener('abort', onInterrupt);
      await this.drain();
    }
    return new Set([...this.targets.values()].filter((state) => state.unavailable?.kind === 'app-exit').map((state) => state.target.name));
  }

  private appExited(failure: TargetFailure): void {
    if (this.interrupting) return;
    const affected: TargetState[] = [];
    for (const name of failure.targetNames) {
      const state = this.targets.get(name);
      if (state !== undefined && this.hasPendingWork(state)) affected.push(state);
    }
    if (affected.length === 0) return;
    this.options.events.onRunError({ error: failure.error });
    const reason = failure.error.message.split('\n')[0] ?? failure.error.message;
    for (const state of affected) {
      this.failTarget(state, { kind: 'app-exit', skip: { cause: 'infrastructure-unavailable', reason } });
    }
    this.wakeUp();
  }

  private hasPendingWork(state: TargetState): boolean {
    return state.setupQueue.length > 0 || state.fileQueue.length > 0 || this.workers.some((worker) =>
      worker.targetName === state.target.name && (worker.queued !== undefined || worker.unit?.pairs.some((pair) => !worker.reported.has(pairKey(pair.test.id, pair.agent, pair.repeat))) === true),
    );
  }

  private checkTimeLimit(limit: TimeLimit): void {
    clearTimeout(this.timeLimitTimer);
    this.timeLimitTimer = undefined;
    if (this.timeLimitHeldSince !== undefined) return;
    const left = this.timeLimitDue - Date.now();
    if (left > 0) this.timeLimitTimer = setTimeout(() => this.checkTimeLimit(limit), left);
    else this.timeUp(limit);
  }

  private hold(
    worker: SchedulerWorker,
    holdId: string,
    attemptId: string,
    step: StepHold,
    attachmentLabels: StepHoldMessage['attachmentLabels'],
  ): void {
    if (this.interrupting) return;

    const attachId = this.attachments.hold(worker.runner, holdId, attemptId, attachmentLabels);
    const beforeStep = this.options.beforeStep ?? (() => Promise.resolve());
    const controller = new AbortController();
    this.holds.set(holdId, { worker, controller });
    this.timeLimitHeldSince ??= Date.now();
    this.updateHeldTime();

    const signal = AbortSignal.any([controller.signal, this.options.interruptSignal]);

    const request = (type: HoldRequestMessage['type']): Promise<HoldReply | undefined> =>
      new Promise((resolve) => {
        if (signal.aborted || !this.holds.has(holdId) || !worker.runner.alive) {
          resolve(undefined);
          return;
        }

        const requestId = uuidv7();
        this.holdReplies.set(requestId, { holdId, resolve });
        worker.runner.send({ type, holdId, requestId });
      });

    const reads: HoldReads = {
      readScreen: async () => {
        const reply = await request('screen-request');
        return reply?.type === 'screen-reply' ? reply.screen : undefined;
      },
      readLogs: async () => {
        const reply = await request('logs-request');
        return reply?.type === 'logs-reply' ? reply.logs : undefined;
      },
    };

    const { number, ...details } = step;
    const held = { ...details, attachId };
    Promise.resolve()
      .then(() => beforeStep(held, { number, signal, labels: attachmentLabels, ...reads, attach: this.attachments.attach }))
      .then(
        () => {
          if (this.endHold(holdId, 'the test resumed') && !signal.aborted && worker.runner.alive) {
            worker.runner.send({ type: 'step-release', holdId });
          }
        },
        (cause: unknown) => {
          const answered = this.endHold(holdId, 'the test hold failed');
          if (!answered || signal.aborted) return;
          const error = serializeError(classifyError(cause));
          if (step.kind === 'step') this.options.events.onRunAbort({ error });
          else if (worker.runner.alive) worker.runner.send({ type: 'step-release', holdId, error });
        },
      );
  }

  private endHold(holdId: string, reason: string): boolean {
    const hold = this.holds.get(holdId);

    if (hold === undefined) {
      return false;
    }

    this.holds.delete(holdId);
    this.attachments.release(holdId, reason);

    for (const [requestId, waiting] of this.holdReplies) {
      if (waiting.holdId === holdId) {
        this.holdReplies.delete(requestId);
        waiting.resolve(undefined);
      }
    }

    this.updateHeldTime();

    if (this.holds.size === 0 && this.timeLimitHeldSince !== undefined) {
      const heldMs = Date.now() - this.timeLimitHeldSince;
      this.timeLimitHeldSince = undefined;

      const limit = this.options.timeLimit;
      if (limit !== undefined && this.timeLimitDue > 0) {
        this.timeLimitDue += heldMs;
        this.checkTimeLimit(limit);
      }
    }
    return true;
  }

  private updateHeldTime(): void {
    if (this.holds.size === 0 && this.heldSince === undefined) return;

    const heldWorkers = new Set([...this.holds.values()].map(({ worker }) => worker));
    const running = this.workers.filter((worker) => worker.unit !== undefined);
    const allHeld = running.length > 0 && running.every((worker) => heldWorkers.has(worker));

    if (allHeld && this.heldSince === undefined) {
      this.heldSince = Date.now();
      this.options.events.onHoldChange?.(this.heldMs, this.heldSince);
    } else if (!allHeld && this.heldSince !== undefined) {
      this.heldMs += Date.now() - this.heldSince;
      this.heldSince = undefined;
      this.options.events.onHoldChange?.(this.heldMs, null);
    }
  }

  private cancelHolds(reason: string, match: (holdId: string, worker: SchedulerWorker) => boolean): void {
    for (const [holdId, hold] of this.holds) {
      if (!match(holdId, hold.worker)) continue;
      this.endHold(holdId, reason);
      hold.controller.abort();
    }
  }

  private wakeUp(): void {
    const resolve = this.wake;
    this.wake = undefined;
    resolve?.();
  }

  private broadcastInterrupt(): void {
    if (!this.interrupting || this.interruptBroadcast) return;
    this.interruptBroadcast = true;
    const skip = this.stopSkip ?? INTERRUPTED_BEFORE_START;
    for (const state of this.targets.values()) this.skipQueues(state, skip);
    const live = [...this.workers];
    for (const worker of live) this.interruptWorker(worker, this.stopSkip);
  }

  private interruptWorker(worker: SchedulerWorker, skip: SkipInfo | undefined): void {
    this.cancelHolds('the run was interrupted', (_, holder) => holder === worker);
    worker.runner.send({ type: 'interrupt', ...(skip === undefined ? {} : { skip }) });
    if (worker.state === 'busy') {
      worker.graceUnit(this.options.interruptGraceMs);
      return;
    }
    const queued = worker.queued;
    worker.queued = undefined;
    if (queued !== undefined) {
      for (const pair of queued.pairs) this.report(unstartedResult(pair, skip ?? INTERRUPTED_BEFORE_START));
    }
    if (worker.state === 'retired') this.revokeReuse(worker);
    else this.retire(worker, false);
  }

  private broadcastForce(): void {
    if (!this.options.forceSignal.aborted || this.forceBroadcast) return;
    this.forceBroadcast = true;
    for (const worker of this.workers) {
      if (worker.runner.alive) worker.terminate(this.options.forceGraceMs);
    }
  }

  private isDone(): boolean {
    for (const state of this.targets.values()) {
      if (state.setupQueue.length > 0 || state.fileQueue.length > 0) return false;
    }
    return !this.workers.some(
      (worker) => worker.state === 'busy' || worker.queued !== undefined,
    );
  }

  private dispatch(): void {
    if (this.interrupting) return;
    for (const worker of this.workers) {
      if (worker.state !== 'idle' || worker.queued === undefined) continue;
      const queued = worker.queued;
      worker.queued = undefined;
      worker.dispatch(queued, this.answersFailures);
      this.reportActiveWorkers();
      this.updateHeldTime();
    }
    for (;;) {
      const state = this.nextTarget();
      if (state === undefined) return;
      const unit = this.takeUnit(state);
      if (unit === undefined) continue;
      const worker = this.acquireWorker(state);
      if (worker === undefined) {
        this.returnUnit(state, unit);
        return;
      }
      if (worker.state === 'idle') {
        worker.dispatch(unit, this.answersFailures);
        this.reportActiveWorkers();
        this.updateHeldTime();
      } else {worker.queued = unit;}
    }
  }

  private reportActiveWorkers(): void {
    this.options.events.onActiveWorkers?.(this.workers.filter((candidate) => candidate.unit !== undefined).length);
  }

  private nextTarget(): TargetState | undefined {
    for (const state of this.targets.values()) {
      if (this.peekUnit(state) === undefined) continue;
      if (this.canPlaceWork(state)) return state;
    }
    return undefined;
  }

  private peekUnit(state: TargetState): WorkUnit | undefined {
    if (state.unavailable !== undefined) return undefined;
    if (state.setupQueue.length > 0) return state.setupQueue[0];
    if (this.hasPendingSetup(state)) return undefined;
    return state.fileQueue[0];
  }

  private hasPendingSetup(state: TargetState): boolean {
    if (state.setupQueue.length > 0) return true;
    return this.workers.some(
      (worker) =>
        worker.targetName === state.target.name &&
        (worker.unit?.kind === 'setup' || worker.queued?.kind === 'setup'),
    );
  }

  private takeUnit(state: TargetState): WorkUnit | undefined {
    for (;;) {
      const unit = this.peekUnit(state);
      if (unit === undefined) return undefined;
      if (unit.kind === 'setup') state.setupQueue.shift();
      else state.fileQueue.shift();

      const runnable = unit.pairs.filter((pair) => {
        const skip = this.dependencySkip(state, pair);
        if (skip === undefined) return true;
        this.report(pairResult(pair, { status: 'skipped', selected: true, skip, attempts: [] }));
        return false;
      });
      if (runnable.length === 0) continue;
      return runnable.length === unit.pairs.length ? unit : { ...unit, pairs: runnable };
    }
  }

  private returnUnit(state: TargetState, unit: WorkUnit): void {
    if (state.unavailable !== undefined) {
      for (const pair of unit.pairs) this.report(unstartedResult(pair, state.unavailable.skip));
      return;
    }
    if (unit.kind === 'setup') state.setupQueue.unshift(unit);
    else state.fileQueue.unshift(unit);
  }

  private dependencySkip(
    state: TargetState,
    pair: TestTargetPair,
  ): ReturnType<typeof setupFailedSkip> | undefined {
    for (const session of consumedSessions(pair.options)) {
      const failedSetup = state.failedSessions.get(session);
      if (failedSetup !== undefined) return setupFailedSkip(session, failedSetup);
    }
    return undefined;
  }

  private canPlaceWork(state: TargetState): boolean {
    if (this.findAvailable(state.target.name) !== undefined) return true;
    if (!this.hasCapacity(state)) return false;
    if (this.workers.length < this.options.workers) return true;
    return this.findRetirableForeignWorker(state.target.name) !== undefined;
  }

  private hasCapacity(state: TargetState): boolean {
    const capacity = state.workers ?? this.options.workers;
    return this.workersOf(state.target.name).length < capacity;
  }

  private workersOf(targetName: string): SchedulerWorker[] {
    return this.workers.filter((worker) => worker.targetName === targetName);
  }

  private acquireWorker(state: TargetState): SchedulerWorker | undefined {
    const available = this.findAvailable(state.target.name);
    if (available !== undefined) return available;
    if (!this.hasCapacity(state)) return undefined;
    if (this.workers.length < this.options.workers) return this.spawn(state);
    const foreign = this.findRetirableForeignWorker(state.target.name);
    if (foreign !== undefined) this.retire(foreign, true);
    return undefined;
  }

  private findAvailable(targetName: string): SchedulerWorker | undefined {
    return this.workers.find(
      (worker) =>
        worker.targetName === targetName &&
        worker.queued === undefined &&
        (worker.state === 'idle' || worker.state === 'starting'),
    );
  }

  private findRetirableForeignWorker(targetName: string): SchedulerWorker | undefined {
    return this.workers.find(
      (worker) => worker.state === 'idle' && worker.targetName !== targetName,
    );
  }

  private spawn(state: TargetState): SchedulerWorker {
    const taken = new Set(this.workersOf(state.target.name).map((worker) => worker.workerSlot));
    let workerSlot = 0;
    while (taken.has(workerSlot)) workerSlot += 1;
    const worker = new SchedulerWorker(
      state.target.name,
      workerSlot,
      this.options.spawn,
      (target, message) => this.onMessage(target, message),
      (target, detail, signal, active) => this.onExit(target, detail, signal, active),
    );
    this.workers.push(worker);
    return worker;
  }

  private retire(worker: SchedulerWorker, preserveResources: boolean): void {
    if (worker.state === 'retired') return;
    worker.state = 'retired';
    worker.shutdown(this.options.forceGraceMs, preserveResources);
  }

  private revokeReuse(worker: SchedulerWorker): void {
    worker.shutdown(this.options.forceGraceMs, false);
  }

  private forget(worker: SchedulerWorker): void {
    const index = this.workers.indexOf(worker);
    if (index !== -1) this.workers.splice(index, 1);
  }

  private targetState(worker: SchedulerWorker): TargetState {
    const state = this.targets.get(worker.targetName);
    if (state === undefined) {
      throw new Error(`worker bound to unknown target "${worker.targetName}"`);
    }
    return state;
  }

  private onMessage(worker: SchedulerWorker, message: WorkerToMain): void {
    if (worker.brokeProtocol) return;
    switch (message.type) {
      case 'ready': {
        if (worker.state === 'retired') break;
        worker.becameReady = true;
        this.targetState(worker).initFailures = 0;
        worker.state = 'idle';
        this.wakeUp();
        break;
      }
      case 'pair-start': {
        worker.inFlightPair = pairKey(message.testId, message.agent, message.repeat);
        if (message.serialId !== undefined) {
          worker
            .serialGroup(serialGroupId(message.serialId, worker.targetName, message.agent, message.repeat))
            .memberStarted(message.testId);
        }
        const { type: _type, ...start } = message;
        this.options.events.onTestStart?.(start, worker.targetName);
        break;
      }
      case 'attempt-deadline': {
        worker.watch(message);
        break;
      }
      case 'attempt-end': {
        worker.unwatch();
        this.cancelHolds('the test attempt ended', (_, holder) => holder === worker);
        this.attachments.endAttempt(worker.runner);
        break;
      }
      case 'pong': {
        worker.pong();
        break;
      }
      case 'step-hold': {
        this.hold(worker, message.holdId, message.attemptId, message.step, message.attachmentLabels);
        break;
      }
      case 'step-cancel': {
        this.cancelHolds('the test hold ended', (holdId) => holdId === message.holdId);
        break;
      }
      case 'screen-reply':
      case 'logs-reply': {
        this.holdReplies.get(message.requestId)?.resolve(message);
        this.holdReplies.delete(message.requestId);
        break;
      }
      case 'step-attachment-reply': {
        this.attachments.reply(worker.runner, message);
        break;
      }
      case 'progress': {
        this.options.events.onProgress?.(
          { testId: message.testId, agent: message.agent, repeat: message.repeat },
          worker.targetName,
          message.progress,
        );
        break;
      }
      case 'output': {
        const { type: _type, ...output } = message;
        this.options.events.onOutput?.(output, worker.targetName);
        break;
      }
      case 'notice': {
        if (message.perTarget === true) {
          const { notices } = this.targetState(worker);
          if (notices.has(message.message)) break;
          notices.add(message.message);
        }
        this.options.events.onNotice?.(message.message, worker.targetName);
        break;
      }
      case 'result': {
        this.handleResult(worker, message);
        break;
      }
      case 'serial-group': {
        worker.serialGroups.delete(message.group.id);
        worker.deliveredGroups.set(message.group.id, message.group);
        this.options.events.onSerialGroup(message.group);
        break;
      }
      case 'attempt-start': {
        worker.pairAttempts(pairKey(message.testId, message.agent, message.repeat)).running = message.index;
        this.options.events.onAttemptStarted?.({ testId: message.testId, agent: message.agent, repeat: message.repeat }, message.index, worker.targetName);
        break;
      }
      case 'attempt': {
        const attempts = worker.pairAttempts(pairKey(message.testId, message.agent, message.repeat));
        attempts.finished.push(message.attempt);
        attempts.running = undefined;
        this.options.events.onAttemptFinished?.({ testId: message.testId, agent: message.agent, repeat: message.repeat }, message.attempt, worker.targetName);
        break;
      }
      case 'serial-member': {
        worker.serialGroup(message.groupId).memberFinished(message.attempt, message.member);
        break;
      }
      case 'serial-attempt': {
        worker.serialGroup(message.groupId).attemptFinished(message.attempt);
        break;
      }
      case 'unit-done': {
        for (const runError of message.runErrors) this.options.events.onRunError(runError);
        if (message.debug !== undefined) this.options.events.onDebug?.(message.debug);
        if (message.aiTrace !== undefined) this.options.events.onAiTrace?.(message.aiTrace);
        const unit = worker.unit;
        worker.unit = undefined;
        worker.inFlightPair = undefined;
        worker.endUnitGrace();
        this.reportActiveWorkers();
        this.updateHeldTime();
        if (unit !== undefined && unit.id !== message.unitId) {
          this.options.events.onRunError({
            error: serializeError(
              new InfrastructureError(
                'WORKER_PROTOCOL',
                `worker reported unit "${message.unitId}" while running "${unit.id}"`,
              ),
            ),
          });
        }
        if (worker.state !== 'retired') {
          if (worker.killed || this.targetState(worker).unavailable !== undefined) this.retire(worker, false);
          else if (worker.sawFailure) this.retire(worker, !this.interrupting);
          else worker.state = 'idle';
        }
        this.wakeUp();
        break;
      }
      case 'cleanup-error': {
        this.options.events.onRunError(message.runError);
        break;
      }
      case 'shutdown-done': {
        for (const runError of message.runErrors) this.options.events.onRunError(runError);
        if (message.debug !== undefined) this.options.events.onDebug?.(message.debug);
        if (message.aiTrace !== undefined) this.options.events.onAiTrace?.(message.aiTrace);
        break;
      }
      case 'fatal': {
        this.options.events.onRunError({ error: message.error });
        worker.killed = true;
        if (worker.state === 'idle' || worker.state === 'starting') worker.state = 'retired';
        worker.runner.kill();
        break;
      }
      case 'run-abort': {
        this.options.events.onRunAbort({ error: message.error });
        break;
      }
    }
  }

  private recordSetupOutcome(state: TargetState, result: ResultRecord): void {
    if (result.status === 'passed' || result.status === 'flaky') return;
    for (const session of result.test.sessions) {
      state.failedSessions.set(session, result.test.id);
    }
  }

  private handleResult(worker: SchedulerWorker, message: Extract<WorkerToMain, { type: 'result' }>): void {
    const state = this.targetState(worker);
    const key = pairKey(message.result.test.id, message.result.agent, message.result.repeat);
    const delivered = worker.attempts.get(key)?.finished;
    if (message.result.attempts === undefined && (message.attemptCount === undefined || (delivered?.length ?? 0) !== message.attemptCount)) {
      const seen = new Set(delivered?.map((attempt) => attempt.index));
      let missing = 0;
      while (seen.has(missing)) missing += 1;
      worker.pairAttempts(key).running ??= missing;
      worker.inFlightPair = key;
      worker.brokeProtocol = true;
      worker.killed = true;
      this.options.events.onRunError({
        error: serializeError(
          new InfrastructureError(
            'WORKER_PROTOCOL',
            `worker left the attempts out of its result for "${message.result.test.id}": ${String(delivered?.length ?? 0)} arrived, ${String(message.attemptCount ?? 'no count')} declared`,
          ),
        ),
      });
      worker.runner.kill();
      return;
    }
    const result = decodeResult(message.result, state.target, delivered);
    worker.reported.add(key);
    worker.attempts.delete(key);
    if (result.status !== 'passed' && result.status !== 'flaky' && result.status !== 'skipped') {
      worker.sawFailure = true;
    }
    if (result.test.kind === 'setup') this.recordSetupOutcome(state, result);
    if (this.report(result) && this.answersFailures) worker.runner.send({ type: 'continue' });
  }

  private onExit(worker: SchedulerWorker, detail: string, signal: NodeJS.Signals | null, active: WatchedAttempt | undefined): void {
    const reason = 'the worker exited';
    const tracked = this.workers.includes(worker);
    this.forget(worker);
    this.cancelHolds(reason, (_, holder) => holder === worker);
    this.attachments.workerExited(worker.runner, reason);
    this.updateHeldTime();

    const state = this.targetState(worker);
    const unit = worker.unit;
    worker.unit = undefined;
    if (unit !== undefined) this.reportActiveWorkers();

    if (worker.queued !== undefined) {
      this.returnUnit(state, worker.queued);
      worker.queued = undefined;
    }

    if (unit !== undefined) {
      const externalInterrupt = (this.options.externalInterruptSignal ?? this.options.interruptSignal).aborted;
      const asked =
        worker.terminated ||
        worker.killed ||
        (externalInterrupt && (isInterruptSignal(signal) || signal === 'SIGKILL'));
      if (!asked && state.unavailable?.kind !== 'app-exit') {
        this.options.events.onRunError({
          error: serializeError(
            new InfrastructureError(
              'WORKER_EXIT',
              `worker for target "${worker.targetName}" exited unexpectedly (${detail}) during ${unit.id}`,
            ),
          ),
        });
      }
      this.synthesizeCrashResults(state, worker, unit, active, asked);
    } else if (tracked && !worker.becameReady && state.unavailable === undefined) {
      if (!this.interrupting && !this.excusedSignal(worker, signal)) {
        state.initFailures += 1;
        if (state.initFailures >= MAX_INIT_FAILURES) this.failTarget(state, { kind: 'worker-start', skip: WORKER_START_FAILED });
      }
    }
    this.wakeUp();
  }

  private excusedSignal(worker: SchedulerWorker, signal: NodeJS.Signals | null): boolean {
    if (!isInterruptSignal(signal)) return false;
    this.signalledWave ??= new Set([...this.workers, worker]);
    return this.signalledWave.has(worker);
  }

  private synthesizeCrashResults(
    state: TargetState,
    worker: SchedulerWorker,
    unit: WorkUnit,
    active: WatchedAttempt | undefined,
    asked: boolean,
  ): void {
    const appExited = state.unavailable?.kind === 'app-exit';
    const interrupted = appExited || (this.interrupting && asked);
    const skip = state.unavailable?.skip ?? this.stopSkip ?? INTERRUPTED_BEFORE_START;
    const crash = serializeError(new InfrastructureError('WORKER_CRASH', 'worker process exited during this test'));
    const hung = appExited ? undefined : worker.hung;
    const hungPair = hung === undefined ? undefined : unit.pairs.find((pair) => pairKey(pair.test.id, pair.agent, pair.repeat) === hung.pair);
    const hungGroupId =
      hungPair?.test.serialId === undefined
        ? undefined
        : serialGroupId(hungPair.test.serialId, worker.targetName, hungPair.agent, hungPair.repeat);
    const settleGroup = (groupId: string, members: readonly TestTargetPair[]) => {
      const progress = worker.serialGroups.get(groupId);
      if (progress === undefined) return undefined;
      if (hung !== undefined && groupId === hungGroupId) return progress.crashed(members, state.target, hangError(hung), 'timed-out');
      if (interrupted) return progress.interrupted(members, state.target, skip);
      return progress.crashed(members, state.target, crash, 'failed');
    };
    const settledGroups = new Set<string>();
    const rescheduled: TestTargetPair[] = [];
    for (const pair of unit.pairs) {
      const key = pairKey(pair.test.id, pair.agent, pair.repeat);
      if (worker.reported.has(key)) continue;
      const { serialId } = pair.test;
      const groupId = serialId === undefined ? undefined : serialGroupId(serialId, worker.targetName, pair.agent, pair.repeat);
      if (groupId !== undefined) {
        if (settledGroups.has(groupId)) continue;
        const members = unit.pairs.filter(
          (member) => member.test.serialId === serialId && member.agent === pair.agent && member.repeat === pair.repeat,
        );
        const delivered = worker.deliveredGroups.get(groupId);
        if (delivered !== undefined) {
          settledGroups.add(groupId);
          for (const result of memberResults(delivered, members)) {
            if (!worker.reported.has(pairKey(result.test.id, result.agent, result.repeat))) this.report(result);
          }
          continue;
        }
        const settled = settleGroup(groupId, members);
        if (settled !== undefined) {
          settledGroups.add(groupId);
          this.options.events.onSerialGroup(settled.group);
          for (const result of settled.results) this.report(result);
          continue;
        }
      }
      const { finished, running } = worker.attempts.get(key) ?? { finished: [], running: undefined };
      if (hung !== undefined && key === hung.pair) {
        this.markSessionsFailed(state, pair);
        this.report(finishedResult(pair, [...finished, hungAttempt(hung)]));
        continue;
      }
      if (interrupted && !(worker.brokeProtocol && key === worker.inFlightPair)) {
        if (appExited && running !== undefined) {
          this.report(finishedResult(pair, [...finished, interruptedAttempt(active?.pair === key ? active : undefined, running)]));
          continue;
        }
        this.report(
          finished.length === 0
            ? unstartedResult(pair, skip)
            : finishedResult(pair, finished),
        );
        continue;
      }
      if (hung !== undefined && (hungGroupId === undefined || groupId !== hungGroupId)) {
        rescheduled.push(pair);
        continue;
      }
      this.markSessionsFailed(state, pair);
      if (key !== worker.inFlightPair) {
        this.report(
          unstartedResult(pair, {
            cause: 'infrastructure-unavailable',
            reason: 'worker process exited before this test started',
          }),
        );
        continue;
      }
      const last = finished.at(-1);
      if (last !== undefined && running === undefined) {
        this.report(
          finishedResult(pair, [
            ...finished.slice(0, -1),
            { ...last, secondaryErrors: [...last.secondaryErrors, crash], cleanup: 'forced' },
          ]),
        );
        continue;
      }
      this.report(
        pairResult(pair, {
          status: 'failed',
          selected: true,
          attempts: [
            ...finished,
            {
              id: uuidv7(),
              index: running ?? finished.length,
              status: 'failed',
              startedAt: timestamp(),
              durationMs: 0,
              steps: [],
              artifacts: [],
              error: crash,
              secondaryErrors: [],
              cleanup: 'forced',
            },
          ],
        }),
      );
    }
    if (rescheduled.length > 0) this.returnUnit(state, { ...unit, pairs: rescheduled });
  }

  private markSessionsFailed(state: TargetState, pair: TestTargetPair): void {
    if (pair.test.kind !== 'setup') return;
    for (const session of pair.test.sessions) {
      state.failedSessions.set(session, pair.test.id);
    }
  }

  private failTarget(state: TargetState, unavailable: TargetUnavailable): void {
    if (state.unavailable === undefined && unavailable.kind === 'worker-start') {
      this.options.events.onRunError({
        error: serializeError(
          new InfrastructureError(
            'WORKER_INIT_FAILED',
            `workers for target "${state.target.name}" failed to start ${MAX_INIT_FAILURES} times; remaining units skipped`,
          ),
        ),
      });
    }
    state.unavailable = unavailable;
    this.skipQueues(state, unavailable.skip);
    if (unavailable.kind !== 'app-exit') return;
    for (const worker of this.workersOf(state.target.name)) this.interruptWorker(worker, unavailable.skip);
  }

  private async drain(): Promise<void> {
    const remaining = [...this.workers];
    for (const worker of remaining) {
      if (worker.runner.alive) this.revokeReuse(worker);
    }
    await Promise.all(remaining.map((worker) => worker.runner.exit));
  }
}

function hangError(hung: WatchedAttempt): SerializedError {
  return serializeError(
    new TestTimeoutError(
      `test ran past its ${hung.timeoutMs} ms timeout and its worker stopped responding, so the worker was killed`,
    ),
  );
}

function hungAttempt(hung: WatchedAttempt): AttemptRecord {
  return {
    id: hung.id,
    index: hung.index,
    status: 'timed-out',
    startedAt: hung.startedAt,
    durationMs: Date.now() - Date.parse(hung.startedAt),
    steps: [],
    artifacts: [],
    error: hangError(hung),
    secondaryErrors: [],
    cleanup: 'forced',
  };
}

function interruptedAttempt(active: WatchedAttempt | undefined, index: number): AttemptRecord {
  return {
    id: active?.id ?? uuidv7(),
    index,
    status: 'interrupted',
    startedAt: active?.startedAt ?? timestamp(),
    durationMs: active === undefined ? 0 : Date.now() - Date.parse(active.startedAt),
    steps: [],
    artifacts: [],
    secondaryErrors: [],
    cleanup: 'forced',
  };
}
