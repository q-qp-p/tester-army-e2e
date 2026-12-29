import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollectedFile, CollectedTest, Collection } from '../../src/collect/collect.ts';
import type {
  ResolvedTestOptions,
  Selection,
  TestTargetPair,
} from '../../src/collect/select.ts';
import type { SkipInfo } from '../../src/run/records.ts';
import type { ResolvedTarget } from '../../src/config/project.ts';
import type { Engine } from '@e2e-dev/core/lib/engine/index';
import { classifyError, serializeError } from '@e2e-dev/core/lib/internal/errors';
import type { AttemptRecord, ResultRecord, RunError, SerialAttemptRecord, SerialGroupRecord, SerialMemberRecord } from '../../src/run/records.ts';
import { runUnits, type RunUnitsOptions, type TargetFailure } from '../../src/run/scheduler.ts';
import { serialGroupId } from '../../src/run/serial.ts';
import { buildWorkPlans, type TargetWorkPlan, type TimeLimit } from '../../src/run/units.ts';
import type { SpawnUnitRunner, UnitRunner, UnitRunnerEvents } from '../../src/run/unit-runner.ts';
import type { MainToWorker, RunUnitMessage } from '../../src/run/worker/protocol.ts';
import { stubEngine } from '../helpers/fake-engine.ts';

const defaultOptions: ResolvedTestOptions = {
  timeout: 30_000,
  retries: 0,
  platforms: undefined, targets: undefined,
  session: undefined,
  sessions: [],
  agents: ['default'],
  agentContext: undefined,
  skipReason: undefined,
  expectedFailure: undefined,
  serial: false,
  trace: undefined,
  video: undefined,
  failOnAppError: undefined,
};

function makeTarget(name: string, index: number, engine: Engine = stubEngine('web')): ResolvedTarget {
  return {
    name,
    index,
    platform: engine.platform,
    engine,
    appIdentity: 'stub',
    environment: 'test',
    needs: [],
    trace: { mode: 'off', source: 'default' },
    video: { mode: 'off', source: 'default' },
    fullyParallel: false,
    failOnAppError: false,
    tests: ['tests/**/*.e2e.ts'],
    grep: undefined,
    grepInvert: undefined,
  };
}

function makeTest(file: string, title: string, overrides: Partial<CollectedTest> = {}): CollectedTest {
  return {
    kind: 'test',
    title,
    titlePath: [title],
    names: [],
    declarationIndex: 0,
    options: {},
    sessions: [],
    tags: [],
    fn: () => undefined,
    fixtures: [],
    group: undefined,
    mode: 'normal',
    source: undefined,
    file,
    id: `${file}::${title}`,
    serialRoot: undefined,
    parallel: { declared: false, ordered: undefined, suiteHooks: false },
    serialId: undefined,
    selected: true,
    screenshotTitleShared: false,
    ...overrides,
  };
}

function makePair(
  test: CollectedTest,
  target: ResolvedTarget,
  overrides: Partial<TestTargetPair> = {},
): TestTargetPair {
  return { test, target, agent: 'default', repeat: 0, options: defaultOptions, disposition: 'run', skip: undefined, ...overrides };
}

function makeCollection(files: readonly string[], pairs: readonly TestTargetPair[]): Collection {
  const collected: CollectedFile[] = files.map((file) => ({
    file,
    absolutePath: `/project/${file}`,
    registration: { tests: [], hooks: [] },
    tests: pairs.filter((pair) => pair.test.file === file).map((pair) => pair.test),
    selected: true,
  }));
  return {
    files: collected,
    tests: collected.flatMap((file) => file.tests),
    nearMisses: [],
    unmatchedPositionals: [],
    uncollected: [],
  };
}

function makeSelection(perTarget: readonly { target: ResolvedTarget; pairs: TestTargetPair[] }[]): Selection {
  return { pairs: perTarget.flatMap((entry) => entry.pairs), perTarget };
}

interface FakeBehaviour {
  readonly shutdownUntil?: 'final' | 'terminate';
  readonly disposal?: { readonly delayMs: number; readonly runErrors?: readonly RunError[] };
  readonly onControl?: (message: MainToWorker) => void;
  readonly status?: Record<string, ResultRecord['status']>;
  readonly unitMs?: number;
  readonly crashOn?: readonly string[];
  readonly fatalOn?: readonly string[];
  readonly fatalBeforeDone?: readonly string[];
  readonly fatalBeforeReadyBelow?: number;
  readonly fatalWhenIdle?: { readonly afterUnit: string; readonly delayMs: number };
  readonly killExitMs?: number;
  readonly unitMsById?: Record<string, number>;
  readonly failInit?: readonly string[];
  readonly failInitFrom?: number;
  readonly neverReady?: readonly string[];
  readonly hangOn?: readonly string[];
  readonly attemptsBeforeHang?: readonly AttemptRecord[];
  readonly exitDuringNextAttemptOnInterrupt?: boolean;
  readonly signalOnInterrupt?: NodeJS.Signals;
  readonly exitSynchronouslyOnInterrupt?: boolean;
  readonly startAttemptBeforeHang?: boolean;
  readonly serialRunsBeforeHang?: readonly SerialAttemptRecord[];
  readonly serialGroupBeforeHang?: boolean;
  readonly serialMembersBeforeHang?: readonly SerialMemberRecord[];
  readonly exitInsteadOfHang?: boolean;
  readonly ignoreTerminate?: boolean;
  readonly overrun?: Record<string, 'blocked' | 'slow-teardown'>;
  readonly attemptsBeforeOverrun?: readonly AttemptRecord[];
  readonly lostAttempt?: { readonly testId: string; readonly lost: AttemptRecord; readonly delivered: AttemptRecord };
  readonly signalledInit?: { readonly workers: number; readonly signal: NodeJS.Signals };
}

const FAILED_ATTEMPT: AttemptRecord = {
  id: 'attempt-0',
  index: 0,
  status: 'failed',
  startedAt: '2026-01-01T00:00:00.000Z',
  durationMs: 5,
  steps: [],
  artifacts: [],
  error: serializeError(classifyError(new Error('first attempt fails'))),
  secondaryErrors: [],
  cleanup: 'complete',
};

const PASSED_RETRY: AttemptRecord = {
  id: 'attempt-1',
  index: 1,
  status: 'passed',
  startedAt: '2026-01-01T00:00:01.000Z',
  durationMs: 5,
  steps: [],
  artifacts: [],
  secondaryErrors: [],
  cleanup: 'complete',
};

const WATCHDOG_MS = 20;
const SLOW_TEARDOWN_MS = 12_000;

class FakeFleet {
  readonly spawned: { targetName: string; workerSlot: number }[] = [];
  readonly killed: number[] = [];
  readonly completedDisposals: number[] = [];
  readonly unitsByWorker: RunUnitMessage[][] = [];
  readonly controlMessages: MainToWorker['type'][] = [];
  readonly controls: { worker: number; message: MainToWorker }[] = [];
  readonly interruptSkips: (SkipInfo | undefined)[] = [];
  live = 0;
  peakLive = 0;
  private readonly liveByTarget = new Map<string, number>();
  readonly peakLiveByTarget = new Map<string, number>();
  private hungCount = 0;
  private readonly waiters: (() => boolean)[] = [];

  constructor(private readonly behaviour: FakeBehaviour = {}) {}

  private flushWaiters(): void {
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      if (this.waiters[index]!()) this.waiters.splice(index, 1);
    }
  }

  private waitFor(ready: () => boolean): Promise<void> {
    if (ready()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waiters.push(() => {
        if (!ready()) return false;
        resolve();
        return true;
      });
    });
  }

  waitForHang(count = 1): Promise<void> {
    return this.waitFor(() => this.hungCount >= count);
  }

  waitForControl(type: MainToWorker['type'], count = 1): Promise<void> {
    return this.waitFor(() => this.controlMessages.filter((message) => message === type).length >= count);
  }

  waitForSpawn(count = 1): Promise<void> {
    return this.waitFor(() => this.spawned.length >= count);
  }

  onControl(): void {
    this.flushWaiters();
  }

  onHang(): void {
    this.hungCount += 1;
    this.flushWaiters();
  }

  readonly spawn: SpawnUnitRunner = (targetName, workerSlot, events) => {
    const index = this.spawned.length;
    this.spawned.push({ targetName, workerSlot });
    this.unitsByWorker.push([]);
    this.live += 1;
    this.peakLive = Math.max(this.peakLive, this.live);
    const liveForTarget = (this.liveByTarget.get(targetName) ?? 0) + 1;
    this.liveByTarget.set(targetName, liveForTarget);
    this.peakLiveByTarget.set(targetName, Math.max(this.peakLiveByTarget.get(targetName) ?? 0, liveForTarget));
    this.flushWaiters();
    return new FakeRunner(index, targetName, events, this, this.behaviour);
  };

  onExit(targetName: string): void {
    this.live -= 1;
    this.liveByTarget.set(targetName, (this.liveByTarget.get(targetName) ?? 1) - 1);
  }
}

class FakeRunner implements UnitRunner {
  readonly exit: Promise<void>;
  private finish!: () => void;
  private exited = false;
  private blocked = false;
  private disposing = false;
  private dying = false;

  constructor(
    private readonly index: number,
    private readonly targetName: string,
    private readonly events: UnitRunnerEvents,
    private readonly fleet: FakeFleet,
    private readonly behaviour: FakeBehaviour,
  ) {
    this.exit = new Promise<void>((resolve) => {
      this.finish = resolve;
    });
    setTimeout(() => {
      if (this.exited) return;
      if (behaviour.neverReady?.includes(targetName) === true) return;
      const signalled = behaviour.signalledInit;
      if (signalled !== undefined) {
        if (index < signalled.workers) this.end(`code null, signal ${signalled.signal}`, signalled.signal);
        return;
      }
      if (behaviour.failInit?.includes(targetName) === true || index >= (behaviour.failInitFrom ?? Infinity)) {
        this.end('init failed');
        return;
      }
      if (index < (behaviour.fatalBeforeReadyBelow ?? 0)) this.reportFatal();
      this.events.onMessage({ type: 'ready' });
    }, 0);
  }

  get alive(): boolean {
    return !this.exited;
  }

  send(message: MainToWorker): void {
    if (this.exited || this.dying) return;
    if (message.type !== 'run-unit') {
      this.fleet.controlMessages.push(message.type);
      this.fleet.controls.push({ worker: this.index, message });
      this.behaviour.onControl?.(message);
      this.fleet.onControl();
    }
    if (message.type === 'interrupt') this.fleet.interruptSkips.push(message.skip);
    if (message.type === 'interrupt' && this.behaviour.exitSynchronouslyOnInterrupt === true) {
      this.end('interrupted');
      return;
    }
    if (message.type === 'interrupt' && this.behaviour.exitDuringNextAttemptOnInterrupt === true) {
      setTimeout(() => this.end('code 7, signal null'), 0);
      return;
    }
    if (message.type === 'interrupt' && this.behaviour.signalOnInterrupt !== undefined) {
      const sig = this.behaviour.signalOnInterrupt;
      setTimeout(() => this.end(`code null, signal ${sig}`, sig), 0);
      return;
    }
    if (message.type === 'shutdown') {
      if (this.behaviour.shutdownUntil === 'terminate') return;
      if (this.behaviour.shutdownUntil === 'final' && 'preserveResources' in message) return;
      const disposal = this.behaviour.disposal;
      if (disposal !== undefined) {
        if (this.disposing) return;
        this.disposing = true;
        setTimeout(() => {
          if (this.exited) return;
          this.fleet.completedDisposals.push(this.index);
          this.events.onMessage({ type: 'shutdown-done', runErrors: disposal.runErrors ?? [] });
          this.end('shut down');
        }, disposal.delayMs);
        return;
      }
      setTimeout(() => this.end('shut down'), 0);
      return;
    }
    if (message.type === 'terminate') {
      if (this.behaviour.ignoreTerminate !== true) setTimeout(() => this.end('terminated'), 0);
      return;
    }
    if (message.type === 'ping') {
      if (!this.blocked) setTimeout(() => this.events.onMessage({ type: 'pong' }), 0);
      return;
    }
    if (message.type !== 'run-unit') return;
    this.fleet.unitsByWorker[this.index]!.push(message);
    if (this.behaviour.hangOn?.includes(message.unitId) === true) {
      const first = message.pairs[0];
      for (const finishedRun of this.behaviour.serialRunsBeforeHang ?? []) {
        const groupId = serialGroupId(first!.test.serialId!, this.targetName, first!.agent, first!.repeat);
        for (const [index, member] of finishedRun.members.entries()) {
          const pair = message.pairs[index]!;
          this.events.onMessage({ type: 'pair-start', testId: pair.test.id, agent: pair.agent, repeat: pair.repeat, title: pair.test.id, file: pair.test.file, serialId: pair.test.serialId });
          this.events.onMessage({ type: 'serial-member', groupId, attempt: finishedRun, member });
        }
        this.events.onMessage({ type: 'serial-attempt', groupId, attempt: finishedRun });
      }
      if (this.behaviour.serialGroupBeforeHang === true) {
        this.events.onMessage({
          type: 'serial-group',
          group: {
            id: serialGroupId(first!.test.serialId!, this.targetName, first!.agent, first!.repeat),
            serialId: first!.test.serialId!,
            declarationIndex: first!.test.declarationIndex,
            file: first!.test.file,
            titlePath: [],
            targetId: this.targetName,
            platform: 'web',
            agent: first!.agent,
            repeat: first!.repeat,
            memberTestIds: message.pairs.map((pair) => pair.test.id),
            status: 'passed',
            attempts: [...(this.behaviour.serialRunsBeforeHang ?? [])],
          },
        });
      }
      const partial = this.behaviour.serialMembersBeforeHang ?? [];
      if (partial.length > 0) {
        const groupId = serialGroupId(first!.test.serialId!, this.targetName, first!.agent, first!.repeat);
        const attempt = { id: 'group-attempt-partial', index: this.behaviour.serialRunsBeforeHang?.length ?? 0, startedAt: '2026-01-01T00:00:00.000Z' };
        for (const [index, member] of partial.entries()) {
          const pair = message.pairs[index]!;
          this.events.onMessage({ type: 'pair-start', testId: pair.test.id, agent: pair.agent, repeat: pair.repeat, title: pair.test.id, file: pair.test.file, serialId: pair.test.serialId });
          this.events.onMessage({ type: 'serial-member', groupId, attempt, member });
        }
      }
      const attempts = this.behaviour.attemptsBeforeHang ?? [];
      const nextAttempt = this.behaviour.exitDuringNextAttemptOnInterrupt === true || this.behaviour.startAttemptBeforeHang === true;
      if ((attempts.length > 0 || nextAttempt) && first !== undefined) {
        const pair = { testId: first.test.id, agent: first.agent, repeat: first.repeat };
        this.events.onMessage({ type: 'pair-start', ...pair, title: first.test.id, file: first.test.file, serialId: undefined });
        for (const attempt of attempts) {
          this.events.onMessage({ type: 'attempt-start', ...pair, index: attempt.index });
          this.events.onMessage({ type: 'attempt', ...pair, attempt });
        }
        if (nextAttempt) this.events.onMessage({ type: 'attempt-start', ...pair, index: attempts.length });
      }
      if (this.behaviour.exitInsteadOfHang === true) setTimeout(() => this.end('code 7, signal null'), 0);
      this.fleet.onHang();
      return;
    }
    setTimeout(() => this.completeUnit(message), this.behaviour.unitMsById?.[message.unitId] ?? this.behaviour.unitMs ?? 0);
  }

  kill(): void {
    this.fleet.killed.push(this.index);
    const exitMs = this.behaviour.killExitMs;
    if (exitMs === undefined) {
      this.end('killed');
      return;
    }
    this.dying = true;
    setTimeout(() => this.end('killed'), exitMs);
  }

  private async completeUnit(message: RunUnitMessage): Promise<void> {
    if (this.exited) return;
    if (this.behaviour.fatalOn?.includes(message.unitId) === true) {
      this.events.onMessage({ type: 'fatal', error: serializeError(classifyError(new Error('engine exploded'))) });
      return;
    }
    if (this.behaviour.fatalBeforeDone?.includes(message.unitId) === true) this.reportFatal();
    const crash = this.behaviour.crashOn?.includes(message.unitId) === true;
    for (const pair of message.pairs) {
      if (crash) {
        this.events.onMessage({
          type: 'pair-start',
          testId: pair.test.id,
          agent: pair.agent,
          repeat: pair.repeat,
          title: pair.test.id,
          file: pair.test.file,
          serialId: pair.test.serialId,
        });
        this.end('crashed');
        return;
      }
      const overrun = this.behaviour.overrun?.[pair.test.id];
      if (overrun !== undefined) {
        const key = { testId: pair.test.id, agent: pair.agent, repeat: pair.repeat };
        this.events.onMessage({ type: 'pair-start', ...key, title: pair.test.id, file: pair.test.file, serialId: pair.test.serialId });
        const finished = this.behaviour.attemptsBeforeOverrun ?? [];
        for (const attempt of finished) {
          this.events.onMessage({ type: 'attempt-start', ...key, index: attempt.index });
          this.events.onMessage({ type: 'attempt', ...key, attempt });
        }
        this.events.onMessage({ type: 'attempt-start', ...key, index: finished.length });
        this.events.onMessage({ type: 'attempt-deadline', ...key, attempt: finished.length, attemptId: `attempt-${finished.length}`, startedAt: new Date().toISOString(), timeoutMs: WATCHDOG_MS, graceMs: WATCHDOG_MS });
        if (overrun === 'blocked') {
          this.blocked = true;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, SLOW_TEARDOWN_MS));
        if (this.exited) return;
        this.events.onMessage({ type: 'attempt-end' });
      }
      const partial = this.behaviour.lostAttempt;
      if (partial?.testId === pair.test.id) {
        const key = { testId: pair.test.id, agent: pair.agent, repeat: pair.repeat };
        this.events.onMessage({ type: 'pair-start', ...key, title: pair.test.id, file: pair.test.file, serialId: pair.test.serialId });
        this.events.onMessage({ type: 'attempt-start', ...key, index: partial.lost.index });
        this.events.onMessage({ type: 'attempt-start', ...key, index: partial.delivered.index });
        this.events.onMessage({ type: 'attempt', ...key, attempt: partial.delivered });
        this.events.onMessage({
          type: 'result',
          result: { test: pair.test, agent: pair.agent, repeat: pair.repeat, status: 'flaky', selected: true },
          attemptCount: 2,
        });
        continue;
      }
      const status = this.behaviour.status?.[pair.test.id] ?? 'passed';
      this.events.onMessage({
        type: 'result',
        result: { test: pair.test, agent: pair.agent, repeat: pair.repeat, status, selected: true, attempts: [] },
      });
    }
    this.events.onMessage({ type: 'unit-done', unitId: message.unitId, runErrors: [] });
    const fatal = this.behaviour.fatalWhenIdle;
    if (fatal?.afterUnit === message.unitId) {
      setTimeout(() => {
        if (!this.exited && !this.dying) this.reportFatal();
      }, fatal.delayMs);
    }
  }

  private reportFatal(): void {
    this.events.onMessage({ type: 'fatal', error: serializeError(classifyError(new Error('stray exception'))) });
  }

  private end(detail: string, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    this.fleet.onExit(this.targetName);
    this.events.onExit(detail, signal);
    this.finish();
  }
}

interface Collected {
  readonly results: ResultRecord[];
  readonly serialGroups: SerialGroupRecord[];
  readonly runErrors: RunError[];
  readonly failureLimits: [number, number][];
  timeLimits: number;
}

async function run(
  selection: Selection,
  collection: Collection,
  fleet: FakeFleet,
  overrides: {
    workers?: number;
    preparedWorkers?: Record<string, number>;
    interruptSignal?: AbortSignal;
    externalInterruptSignal?: AbortSignal;
    forceSignal?: AbortSignal;
    interruptGraceMs?: number;
    forceGraceMs?: number;
    maxFailures?: number;
    timeLimit?: TimeLimit;
    subscribeTargetFailures?: RunUnitsOptions['subscribeTargetFailures'];
  } = {},
): Promise<Collected> {
  const collected: Collected = { results: [], serialGroups: [], runErrors: [], failureLimits: [], timeLimits: 0 };
  await runUnits({
    ...(overrides.maxFailures === undefined ? {} : { maxFailures: overrides.maxFailures }),
    ...(overrides.timeLimit === undefined ? {} : { timeLimit: overrides.timeLimit }),
    ...(overrides.subscribeTargetFailures === undefined ? {} : { subscribeTargetFailures: overrides.subscribeTargetFailures }),
    plans: buildWorkPlans(selection, collection, '/project', overrides.workers ?? 2).map((plan): TargetWorkPlan => {
      const workers = overrides.preparedWorkers?.[plan.target.name];
      return workers === undefined ? plan : { ...plan, workers };
    }),
    workers: overrides.workers ?? 2,
    interruptGraceMs: overrides.interruptGraceMs ?? 1_000,
    interruptSignal: overrides.interruptSignal ?? new AbortController().signal,
    ...(overrides.externalInterruptSignal === undefined ? {} : { externalInterruptSignal: overrides.externalInterruptSignal }),
    forceSignal: overrides.forceSignal ?? new AbortController().signal,
    forceGraceMs: overrides.forceGraceMs ?? 1_000,
    spawn: fleet.spawn,
    events: {
      onResult: (result) => collected.results.push(result),
      onSerialGroup: (group) => collected.serialGroups.push(group),
      onRunError: (error) => collected.runErrors.push(error),
      onRunAbort: (error) => collected.runErrors.push(error),
      onFailureLimit: (failures, limit) => collected.failureLimits.push([failures, limit]),
      onTimeLimit: () => {
        collected.timeLimits += 1;
      },
    },
  });
  return collected;
}

describe('app command failures', () => {
  afterEach(() => vi.useRealTimers());

  const failure: TargetFailure = {
    targetNames: ['a', 'b'],
    error: { category: 'infrastructure', code: 'APP_UNREACHABLE', message: 'target "a" command exited with code 1 after becoming ready', retryable: false },
  };

  it('delivers a buffered shared command failure before dispatch and runs healthy targets', async () => {
    const perTarget = ['a', 'b', 'healthy'].map((name, index) => {
      const target = makeTarget(name, index);
      return { target, pairs: [makePair(makeTest('tests/a.e2e.ts', 'test'), target)] };
    });
    const fleet = new FakeFleet();
    const unsubscribe = vi.fn();
    const collected = await run(makeSelection(perTarget), makeCollection(['tests/a.e2e.ts'], perTarget.flatMap((entry) => entry.pairs)), fleet, {
      subscribeTargetFailures(receive) {
        receive(failure);
        return unsubscribe;
      },
    });
    expect(collected.results.map((result) => [result.target.name, result.status])).toEqual([
      ['a', 'skipped'], ['b', 'skipped'], ['healthy', 'passed'],
    ]);
    expect(collected.results[0]?.skip?.reason).toBe(failure.error.message);
    expect(collected.runErrors).toEqual([{ error: failure.error }]);
    expect(fleet.spawned.map((worker) => worker.targetName)).toEqual(['healthy']);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('does not dispatch a queued unit or restore resource reuse when a retired starting worker reports ready', async () => {
    const perTarget = ['a', 'healthy'].map((name, index) => {
      const target = makeTarget(name, index);
      return { target, pairs: [makePair(makeTest('tests/a.e2e.ts', 'test'), target)] };
    });
    const fleet = new FakeFleet({ shutdownUntil: 'terminate' });
    vi.useFakeTimers();
    const running = run(makeSelection(perTarget), makeCollection(['tests/a.e2e.ts'], perTarget.flatMap((entry) => entry.pairs)), fleet, {
      workers: 1,
      subscribeTargetFailures(receive) {
        setTimeout(() => receive(failure), 0);
        return () => undefined;
      },
    });
    await vi.runAllTimersAsync();
    const collected = await running;
    expect(collected.results.map((result) => [result.target.name, result.status])).toEqual([
      ['a', 'skipped'], ['healthy', 'passed'],
    ]);
    expect(collected.runErrors).toEqual([{ error: failure.error }]);
    expect(fleet.unitsByWorker[0]).toEqual([]);
    expect(fleet.controls.filter(({ worker, message }) => worker === 0 && message.type === 'shutdown').map(({ message }) => message)).toEqual([
      { type: 'shutdown' },
    ]);
  });

  it('gracefully disposes an app-failed worker after unit-done while healthy work continues', async () => {
    const target = makeTarget('a', 0);
    const healthy = makeTarget('healthy', 1);
    const pairs = [makePair(makeTest('tests/a.e2e.ts', 'finishes'), target)];
    const healthyPairs = ['first', 'second'].map((title) => makePair(makeTest(`tests/${title}.e2e.ts`, title), healthy));
    const fleet = new FakeFleet({ overrun: Object.fromEntries([...pairs, ...healthyPairs].map((pair) => [pair.test.id, 'slow-teardown' as const])) });
    vi.useFakeTimers();
    const running = run(
      makeSelection([{ target, pairs }, { target: healthy, pairs: healthyPairs }]),
      makeCollection([...pairs, ...healthyPairs].map((pair) => pair.test.file), [...pairs, ...healthyPairs]),
      fleet,
      {
        workers: 2,
        preparedWorkers: { a: 1, healthy: 1 },
        interruptGraceMs: 15000,
        subscribeTargetFailures(receive) {
          setTimeout(() => receive(failure), 10);
          return () => undefined;
        },
      },
    );
    await vi.runAllTimersAsync();
    const collected = await running;
    expect(collected.results.map((result) => [result.target.name, result.test.title, result.status])).toEqual([
      ['a', 'finishes', 'passed'], ['healthy', 'first', 'passed'], ['healthy', 'second', 'passed'],
    ]);
    expect(collected.runErrors).toEqual([{ error: failure.error }]);
    expect(fleet.controls.filter(({ worker, message }) => worker === 0 && message.type === 'shutdown').map(({ message }) => message)).toEqual([
      { type: 'shutdown' },
    ]);
    expect(fleet.killed).toEqual([]);
  });

  it('does not report WORKER_EXIT when an app-interrupted worker exits before its grace expires', async () => {
    const target = makeTarget('a', 0);
    const pairs = ['active', 'queued'].map((title) => makePair(makeTest(`tests/${title}.e2e.ts`, title), target));
    const fleet = new FakeFleet({ hangOn: ['file::a::tests/active.e2e.ts'], exitDuringNextAttemptOnInterrupt: true });
    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, {
      workers: 1,
      subscribeTargetFailures(receive) {
        setTimeout(() => receive(failure), 10);
        return () => undefined;
      },
    });
    await vi.runAllTimersAsync();
    const collected = await running;
    expect(collected.results.map((result) => [result.test.title, result.status])).toEqual([
      ['queued', 'skipped'], ['active', 'interrupted'],
    ]);
    expect(collected.results.find((result) => result.test.title === 'queued')?.skip?.reason).toBe(failure.error.message);
    expect(collected.runErrors).toEqual([{ error: failure.error }]);
    expect(fleet.killed).toEqual([]);
  });

  it('reports an active attempt as interrupted when its worker ignores the app exit and is killed', async () => {
    const target = makeTarget('a', 0);
    const pairs = ['spins', 'queued'].map((name, index) => makePair(makeTest('tests/a.e2e.ts', name, { declarationIndex: index }), target));
    const fleet = new FakeFleet({ overrun: { [pairs[0]!.test.id]: 'blocked' } });
    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs }]), makeCollection(['tests/a.e2e.ts'], pairs), fleet, {
      workers: 1,
      interruptGraceMs: 50,
      subscribeTargetFailures(receive) {
        setTimeout(() => receive(failure), 10);
        return () => undefined;
      },
    });
    await vi.runAllTimersAsync();
    const collected = await running;
    expect(collected.results.map((result) => [result.test.title, result.status])).toEqual([
      ['spins', 'interrupted'], ['queued', 'skipped'],
    ]);
    expect(collected.results[0]?.attempts).toEqual([expect.objectContaining({ id: 'attempt-0', index: 0, status: 'interrupted', cleanup: 'forced' })]);
    expect(collected.results[1]?.skip?.reason).toBe(failure.error.message);
    expect(collected.runErrors).toEqual([{ error: failure.error }]);
    expect(fleet.killed).toEqual([0]);
  });

  it('interrupts every starting worker and keeps the app-exit reason when transports exit synchronously', async () => {
    const target = makeTarget('a', 0);
    const pairs = ['first', 'second'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const fleet = new FakeFleet({ neverReady: ['a'], exitSynchronouslyOnInterrupt: true });
    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, {
      workers: 2,
      subscribeTargetFailures(receive) {
        setTimeout(() => receive(failure), 10);
        return () => undefined;
      },
    });
    await vi.runAllTimersAsync();
    const collected = await running;
    expect(fleet.spawned).toHaveLength(2);
    expect(fleet.interruptSkips).toEqual([failure.error.message, failure.error.message].map((reason) => ({ cause: 'infrastructure-unavailable', reason })));
    expect(collected.results.map((result) => [result.test.title, result.status, result.skip?.reason])).toEqual([
      ['first', 'skipped', failure.error.message], ['second', 'skipped', failure.error.message],
    ]);
    expect(collected.runErrors).toEqual([{ error: failure.error }]);
  });

  it.each([false, true])('keeps app interruption when the watchdog kills first, without stopping healthy work at maxFailures (serial: %s)', async (serial) => {
    const target = makeTarget('a', 0);
    const healthy = makeTarget('healthy', 1);
    const pairs = ['spins', 'queued'].map((title, index) => makePair(makeTest('tests/a.e2e.ts', title, {
      declarationIndex: index,
      serialId: serial ? 'tests/a.e2e.ts::group' : undefined,
    }), target));
    const healthyPairs = ['active', 'queued'].map((title) => makePair(makeTest(`tests/${title}.e2e.ts`, title), healthy));
    const fleet = new FakeFleet({ overrun: {
      [pairs[0]!.test.id]: 'blocked',
      [healthyPairs[0]!.test.id]: 'slow-teardown',
    } });
    vi.useFakeTimers();
    const running = run(
      makeSelection([{ target, pairs }, { target: healthy, pairs: healthyPairs }]),
      makeCollection(['tests/a.e2e.ts', ...healthyPairs.map((pair) => pair.test.file)], [...pairs, ...healthyPairs]),
      fleet,
      {
        workers: 2,
        preparedWorkers: { a: 1, healthy: 1 },
        maxFailures: 1,
        interruptGraceMs: 10000,
        subscribeTargetFailures(receive) {
          setTimeout(() => receive(failure), 10);
          return () => undefined;
        },
      },
    );
    await vi.runAllTimersAsync();
    const collected = await running;
    expect(collected.results.filter((result) => result.target.name === 'healthy').map((result) => [result.test.title, result.status])).toEqual([
      ['active', 'passed'], ['queued', 'passed'],
    ]);
    expect(collected.failureLimits).toEqual([]);
    expect(collected.runErrors).toEqual([{ error: failure.error }]);
    expect(fleet.controls.filter(({ worker, message }) => fleet.spawned[worker]?.targetName === 'healthy' && message.type === 'interrupt')).toEqual([]);
    expect(fleet.controlMessages).toContain('ping');
    expect(fleet.killed).toEqual([0]);
    const interrupted = serial ? collected.serialGroups : collected.results.filter((result) => result.test.title === 'spins');
    expect(interrupted.map(({ status }) => status)).toEqual(['interrupted']);
    expect(interrupted[0]?.attempts[0]?.error).toBeUndefined();
  });
});

describe('failure limit', () => {
  it('stops dispatching at the limit, skips every queued pair with the reason, and interrupts the workers with it', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['a', 'b', 'c', 'd', 'e'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const status = Object.fromEntries(pairs.map((pair) => [pair.test.id, 'failed' as const]));
    const fleet = new FakeFleet({ status });

    const collected = await run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, {
      workers: 1,
      maxFailures: 2,
    });

    const byTitle = (title: string) => collected.results.find((result) => result.test.title === title)!;
    expect(collected.results).toHaveLength(5);
    expect(['a', 'b'].map((title) => byTitle(title).status)).toEqual(['failed', 'failed']);
    for (const title of ['c', 'd', 'e']) {
      expect(byTitle(title)).toMatchObject({
        status: 'skipped',
        selected: true,
        skip: { cause: 'failure-limit', reason: 'run stopped after 2 failures (--max-failures 2)' },
      });
    }
    expect(collected.failureLimits).toEqual([[2, 2]]);
    expect(fleet.unitsByWorker.flat()).toHaveLength(2);
    expect(fleet.interruptSkips).toEqual([{ cause: 'failure-limit', reason: 'run stopped after 2 failures (--max-failures 2)' }]);
    expect(collected.runErrors).toEqual([]);
  });

  it('kills a worker that outlives the interrupt grace after the limit without calling it an unexpected exit', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['fails', 'hangs'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const fleet = new FakeFleet({ status: { [pairs[0]!.test.id]: 'failed' }, hangOn: ['file::web::tests/hangs.e2e.ts'] });
    const collected = await run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, {
      workers: 2,
      maxFailures: 1,
      interruptGraceMs: 10,
    });
    expect(collected.runErrors).toEqual([]);
    expect(collected.results.map((result) => [result.test.title, result.status, result.skip?.cause])).toEqual([
      ['fails', 'failed', undefined],
      ['hangs', 'skipped', 'failure-limit'],
    ]);
    expect(fleet.controlMessages).toContain('interrupt');
  });

  it('counts timed-out results below the limit, answers each counted failure with continue, and sends nothing at the limit or without one', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['a', 'b', 'c'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const status = { [pairs[0]!.test.id]: 'timed-out' as const, [pairs[1]!.test.id]: 'failed' as const };
    const runWith = async (maxFailures: number | undefined) => {
      const fleet = new FakeFleet({ status });
      const collected = await run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, {
        workers: 1,
        ...(maxFailures === undefined ? {} : { maxFailures }),
      });
      return {
        collected,
        fleet,
        controls: fleet.controlMessages.filter((type) => type === 'continue' || type === 'interrupt'),
      };
    };

    const below = await runWith(3);
    expect(below.collected.results.map((result) => result.status)).toEqual(['timed-out', 'failed', 'passed']);
    expect(below.collected.failureLimits).toEqual([]);
    expect(below.fleet.interruptSkips).toEqual([]);
    expect(below.controls).toEqual(['continue', 'continue']);

    expect((await runWith(2)).controls).toEqual(['continue', 'interrupt']);
    expect((await runWith(undefined)).controls).toEqual([]);
  });
});

describe('time limit', () => {
  const skip = { cause: 'time-limit', reason: 'run stopped at its time limit of 30 ms (--max-duration)' };

  it('stops dispatching once the time is spent, interrupts the worker running a test, skips every queued pair, and records RUN_TIMEOUT', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['hangs', 'b', 'c'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const fleet = new FakeFleet({ hangOn: ['file::web::tests/hangs.e2e.ts'], startAttemptBeforeHang: true });
    const collected = await run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, {
      workers: 1,
      timeLimit: { ms: 30, source: '--max-duration' },
      interruptGraceMs: 10,
    });
    expect(collected.results.map((result) => [result.test.title, result.status, result.skip])).toEqual([
      ['b', 'skipped', skip],
      ['c', 'skipped', skip],
      ['hangs', 'skipped', skip],
    ]);
    expect(fleet.controlMessages).toEqual(['interrupt']);
    expect(collected.timeLimits).toBe(1);
    expect(collected.failureLimits).toEqual([]);
    expect(fleet.interruptSkips).toEqual([skip]);
    expect(fleet.unitsByWorker.flat()).toHaveLength(1);
    expect(collected.runErrors.map((runError) => [runError.error.code, runError.error.message])).toEqual([
      ['RUN_TIMEOUT', 'run stopped at its time limit of 30 ms (--max-duration): the running tests end as interrupted, the rest are skipped'],
    ]);
  });

  it('lets a run that ends within the time finish whole', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['a', 'b'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const fleet = new FakeFleet();
    const collected = await run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, {
      workers: 1,
      timeLimit: { ms: 60_000, source: 'maxDuration' },
    });
    expect(collected.results.map((result) => result.status)).toEqual(['passed', 'passed']);
    expect(collected.timeLimits).toBe(0);
    expect(fleet.interruptSkips).toEqual([]);
    expect(collected.runErrors).toEqual([]);
  });

  it('leaves a run the failure limit already stopped to that limit', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['fails', 'hangs'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const fleet = new FakeFleet({ status: { [pairs[0]!.test.id]: 'failed' }, hangOn: ['file::web::tests/hangs.e2e.ts'] });
    const collected = await run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, {
      workers: 2,
      maxFailures: 1,
      timeLimit: { ms: 200, source: 'maxDuration' },
      interruptGraceMs: 1_000,
    });
    expect(collected.failureLimits).toEqual([[1, 1]]);
    expect(collected.timeLimits).toBe(0);
    expect(collected.runErrors).toEqual([]);
    expect(collected.results.map((result) => [result.test.title, result.skip?.cause])).toEqual([
      ['fails', undefined],
      ['hangs', 'failure-limit'],
    ]);
  });
});

describe('scheduler disposal', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['retirement', 'final drain'] as const)('lets a worker finish a 12 s disposal within its configured budget during %s and forwards cleanup errors', async (path) => {
    const target = makeTarget('web', 0);
    const pairs = (path === 'retirement' ? ['first', 'next'] : ['first']).map((name) =>
      makePair(makeTest(`tests/${name}.e2e.ts`, name), target),
    );
    const cleanupError = { error: serializeError(classifyError(new Error('engine disposal failed'))) };
    const fleet = new FakeFleet({
      disposal: { delayMs: 12_000, ...(path === 'final drain' ? { runErrors: [cleanupError] } : {}) },
      ...(path === 'retirement' ? { status: { [pairs[0]!.test.id]: 'failed' as const } } : {}),
    });

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, {
      workers: 1, forceGraceMs: 31_000,
    });
    await vi.advanceTimersByTimeAsync(11_000);

    expect(fleet.killed).toEqual([]);
    expect(fleet.completedDisposals).toEqual([]);
    expect(fleet.live).toBe(1);
    expect(fleet.spawned).toHaveLength(1);

    await vi.runAllTimersAsync();
    const collected = await running;
    expect(fleet.killed).toEqual([]);
    expect(fleet.completedDisposals).toEqual(path === 'retirement' ? [0, 1] : [0]);
    expect(fleet.live).toBe(0);
    expect(collected.results.map((result) => result.status)).toEqual(path === 'retirement' ? ['failed', 'passed'] : ['passed']);
    expect(collected.runErrors).toEqual(path === 'final drain' ? [cleanupError] : []);
  });

  it('lets a retired worker finish disposal when the force grace is longer than a timer can wait', async () => {
    const target = makeTarget('web', 0);
    const pair = makePair(makeTest('tests/a.e2e.ts', 'a'), target);
    const fleet = new FakeFleet({ disposal: { delayMs: 12_000 } });

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs: [pair] }]), makeCollection([pair.test.file], [pair]), fleet, {
      workers: 1, forceGraceMs: 2 ** 31,
    });
    await vi.advanceTimersByTimeAsync(13_000);
    const collected = await running;

    expect(fleet.killed).toEqual([]);
    expect(fleet.completedDisposals).toEqual([0]);
    expect(collected.results.map((result) => result.status)).toEqual(['passed']);
  });

  it.each(['retirement', 'final drain'] as const)('gives a worker whose unit outlived an interrupt its shutdown budget during %s', async (path) => {
    const target = makeTarget('web', 0);
    const pair = makePair(makeTest('tests/a.e2e.ts', 'a'), target);
    const fleet = new FakeFleet({
      unitMs: 190,
      disposal: { delayMs: 100 },
      ...(path === 'retirement' ? { status: { [pair.test.id]: 'failed' as const } } : {}),
    });
    const interrupt = new AbortController();

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs: [pair] }]), makeCollection([pair.test.file], [pair]), fleet, {
      workers: 1, interruptSignal: interrupt.signal, interruptGraceMs: 200, forceGraceMs: 300,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(fleet.unitsByWorker[0]).toHaveLength(1);
    interrupt.abort();
    await vi.runAllTimersAsync();
    const collected = await running;

    expect(fleet.killed).toEqual([]);
    expect(fleet.completedDisposals).toEqual([0]);
    expect(collected.results.map((result) => result.status)).toEqual([path === 'retirement' ? 'failed' : 'passed']);
  });

  it('keeps the force budget of a worker whose unit ends after a forced interrupt', async () => {
    const target = makeTarget('web', 0);
    const pair = makePair(makeTest('tests/a.e2e.ts', 'a'), target);
    const fleet = new FakeFleet({ unitMs: 190, ignoreTerminate: true, disposal: { delayMs: 500 } });
    const interrupt = new AbortController();
    const force = new AbortController();

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs: [pair] }]), makeCollection([pair.test.file], [pair]), fleet, {
      workers: 1, interruptSignal: interrupt.signal, forceSignal: force.signal, interruptGraceMs: 10_000, forceGraceMs: 300,
    });
    await vi.advanceTimersByTimeAsync(1);
    interrupt.abort();
    await vi.advanceTimersByTimeAsync(49);
    force.abort();
    await vi.advanceTimersByTimeAsync(290);
    expect(fleet.killed).toEqual([]);

    await vi.advanceTimersByTimeAsync(20);
    expect(fleet.killed).toEqual([0]);
    expect(fleet.completedDisposals).toEqual([]);
    await running;
  });

  it('kills a worker whose disposal outlasts its configured shutdown budget', async () => {
    const target = makeTarget('web', 0);
    const pair = makePair(makeTest('tests/a.e2e.ts', 'a'), target);
    const fleet = new FakeFleet({ disposal: { delayMs: 12_000 } });

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs: [pair] }]), makeCollection([pair.test.file], [pair]), fleet, {
      workers: 1, forceGraceMs: 7_000,
    });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fleet.live).toBe(1);
    expect(fleet.killed).toEqual([]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fleet.killed).toEqual([0]);
    expect(fleet.live).toBe(0);
    expect(fleet.completedDisposals).toEqual([]);
    await running;
  });
});

describe('scheduler capacity', () => {
  it('never exceeds the worker cap and reuses the lowest free slot once a discarded worker exits', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) =>
      makePair(makeTest(`tests/${name}.e2e.ts`, name), target),
    );
    const files = pairs.map((pair) => pair.test.file);
    const status = Object.fromEntries(
      pairs.map((pair) => [pair.test.id, 'failed' as const]),
    );
    const fleet = new FakeFleet({ status });

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(files, pairs),
      fleet,
      { workers: 2 },
    );

    expect(collected.results).toHaveLength(6);
    expect(fleet.peakLive).toBeLessThanOrEqual(2);
    const slots = fleet.spawned.map((worker) => worker.workerSlot);
    expect(fleet.spawned.length).toBeGreaterThan(2);
    expect(new Set(slots)).toEqual(new Set([0, 1]));
    expect(slots[0]).toBe(0);
  });

  it('grants reuse to a replacement and revokes it from a live retired worker at final drain', async () => {
    const target = makeTarget('ios', 0);
    const pair = makePair(makeTest('tests/a.e2e.ts', 'a'), target);
    const fleet = new FakeFleet({ status: { [pair.test.id]: 'failed' }, shutdownUntil: 'final' });
    const collected = await run(makeSelection([{ target, pairs: [pair] }]), makeCollection([pair.test.file], [pair]), fleet, { workers: 1 });
    expect(collected.results.map((result) => result.status)).toEqual(['failed']);
    expect(fleet.controls).toEqual([
      { worker: 0, message: { type: 'shutdown', preserveResources: true } },
      { worker: 0, message: { type: 'shutdown' } },
    ]);
  });

  it('forces a live retired worker whose reusable disposal is still pending', async () => {
    const target = makeTarget('ios', 0);
    const pairs = ['a', 'b'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const interrupt = new AbortController();
    const force = new AbortController();
    const fleet = new FakeFleet({
      status: { [pairs[0]!.test.id]: 'failed' },
      shutdownUntil: 'terminate',
      onControl: (message) => {
        if (message.type === 'shutdown') {
          interrupt.abort();
          force.abort();
        }
      },
    });
    const collected = await run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, {
      workers: 1, interruptSignal: interrupt.signal, forceSignal: force.signal,
    });
    expect(collected.results.map((result) => result.status)).toEqual(['failed', 'skipped']);
    expect(fleet.controls).toEqual([
      { worker: 0, message: { type: 'shutdown', preserveResources: true } },
      { worker: 0, message: { type: 'interrupt' } },
      { worker: 0, message: { type: 'shutdown' } },
      { worker: 0, message: { type: 'terminate' } },
      { worker: 0, message: { type: 'shutdown' } },
    ]);
  });

  it('caps a target at the workers its engine reported from prepare and hands the rest of the run cap to other targets', async () => {
    const ios = makeTarget('ios', 0);
    const web = makeTarget('web', 1);
    const files = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => `tests/${name}.e2e.ts`);
    const tests = files.map((file) => makeTest(file, 'case'));
    const iosPairs = tests.map((test) => makePair(test, ios));
    const webPairs = tests.map((test) => makePair(test, web));
    const fleet = new FakeFleet();

    const collected = await run(
      makeSelection([{ target: ios, pairs: iosPairs }, { target: web, pairs: webPairs }]),
      makeCollection(files, iosPairs),
      fleet,
      { workers: 4, preparedWorkers: { ios: 2 } },
    );

    expect(collected.results).toHaveLength(12);
    expect(fleet.peakLive).toBeLessThanOrEqual(4);
    expect(fleet.spawned.filter((worker) => worker.targetName === 'ios').map((worker) => worker.workerSlot)).toEqual([0, 1]);
    expect(fleet.peakLiveByTarget.get('ios')).toBe(2);
    expect(fleet.spawned.slice(0, 4).map((worker) => worker.targetName)).toEqual(['ios', 'ios', 'web', 'web']);
  });

  it('replaces a discarded worker of a capped target only once its exit freed the slot', async () => {
    const target = makeTarget('ios', 0);
    const pairs = ['a', 'b', 'c', 'd'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const files = pairs.map((pair) => pair.test.file);
    const status = Object.fromEntries(pairs.map((pair) => [pair.test.id, 'failed' as const]));
    const fleet = new FakeFleet({ status });

    const collected = await run(makeSelection([{ target, pairs }]), makeCollection(files, pairs), fleet, { workers: 3, preparedWorkers: { ios: 1 } });

    expect(collected.results).toHaveLength(4);
    expect(fleet.spawned.length).toBe(4);
    expect(fleet.spawned.map((worker) => worker.workerSlot)).toEqual([0, 0, 0, 0]);
    expect(fleet.peakLiveByTarget.get('ios')).toBe(1);
  });

  it('spawns no worker for a unit that dissolves into skips', async () => {
    const target = makeTarget('web', 0);
    const setup = makePair(
      makeTest('tests/setup.e2e.ts', 'login', {
        kind: 'setup',
        sessions: ['user'],
        id: 'setup::user',
      }),
      target,
    );
    const dependents = ['a', 'b'].map((name) =>
      makePair(makeTest(`tests/${name}.e2e.ts`, name), target, {
        options: { ...defaultOptions, session: 'user' },
      }),
    );
    const pairs = [setup, ...dependents];
    const fleet = new FakeFleet({ status: { 'setup::user': 'failed' } });

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(
        pairs.map((pair) => pair.test.file),
        pairs,
      ),
      fleet,
      { workers: 4 },
    );

    expect(fleet.spawned).toHaveLength(1);
    const dependentResults = collected.results.filter((result) => result.test.kind === 'test');
    expect(dependentResults).toHaveLength(2);
    for (const result of dependentResults) {
      expect(result.status).toBe('skipped');
      expect(result.skip?.cause).toBe('setup-failed');
      expect(result.skip?.relatedId).toBe('setup::user');
    }
  });
});

describe('scheduler gating and dispatch', () => {
  it('completes every setup before dispatching ordinary units', async () => {
    const target = makeTarget('web', 0);
    const setup = makePair(
      makeTest('tests/setup.e2e.ts', 'login', {
        kind: 'setup',
        sessions: ['user'],
        id: 'setup::user',
      }),
      target,
    );
    const ordinary = ['a', 'b'].map((name) =>
      makePair(makeTest(`tests/${name}.e2e.ts`, name), target),
    );
    const pairs = [setup, ...ordinary];
    const fleet = new FakeFleet();

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(
        pairs.map((pair) => pair.test.file),
        pairs,
      ),
      fleet,
      { workers: 3 },
    );

    expect(collected.results).toHaveLength(3);
    const dispatchedIds = fleet.unitsByWorker.flat().map((unit) => unit.unitId);
    expect(dispatchedIds[0]).toContain('setup::');
    const firstWorkerUnits = fleet.unitsByWorker[0]!;
    expect(firstWorkerUnits[0]!.kind).toBe('setup');
    expect(collected.results[0]!.test.kind).toBe('setup');
  });

  it('dispatches only the reportable identity of each test', async () => {
    const target = makeTarget('web', 0);
    const test = makeTest('tests/a.e2e.ts', 'a', {
      titlePath: ['suite', 'a'],
      names: ['suite'],
      options: { retries: 2 },
      tags: ['@smoke'],
      source: { file: 'tests/a.e2e.ts', line: 3, column: 1 },
      fixtures: [{ name: 'user', fn: async () => undefined, names: [], scope: 'test', auto: false, layer: 0 }],
    });
    const fleet = new FakeFleet();

    await run(makeSelection([{ target, pairs: [makePair(test, target)] }]), makeCollection([test.file], [makePair(test, target)]), fleet);

    expect(fleet.unitsByWorker.flat()[0]!.pairs[0]!.test).toStrictEqual({
      kind: 'test',
      title: 'a',
      titlePath: ['suite', 'a'],
      declarationIndex: 0,
      sessions: [],
      tags: ['@smoke'],
      source: { file: 'tests/a.e2e.ts', line: 3, column: 1 },
      file: 'tests/a.e2e.ts',
      id: 'tests/a.e2e.ts::a',
      serialId: undefined,
    });
  });

  it('runs units for several targets under a single worker cap', async () => {
    const web = makeTarget('web', 0);
    const firefox = makeTarget('firefox', 1);
    const perTarget = [web, firefox].map((target) => ({
      target,
      pairs: ['a', 'b'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target)),
    }));
    const fleet = new FakeFleet();

    const collected = await run(
      makeSelection(perTarget),
      makeCollection(['tests/a.e2e.ts', 'tests/b.e2e.ts'], perTarget[0]!.pairs),
      fleet,
      { workers: 1 },
    );

    expect(collected.results).toHaveLength(4);
    expect(fleet.peakLive).toBe(1);
    expect(new Set(fleet.spawned.map((worker) => worker.targetName))).toEqual(
      new Set(['web', 'firefox']),
    );
  });

  it('dispatches the targets, and each target\'s files, in the order its plans hold them, whatever their names', async () => {
    const web = makeTarget('web', 0);
    const firefox = makeTarget('firefox', 1);
    const files = ['tests/c.e2e.ts', 'tests/a.e2e.ts', 'tests/b.e2e.ts'];
    const perTarget = [firefox, web].map((target) => ({
      target,
      pairs: files.map((file) => makePair(makeTest(file, file), target)),
    }));
    const fleet = new FakeFleet();

    await run(makeSelection(perTarget), makeCollection(files, perTarget[0]!.pairs), fleet, { workers: 1 });

    expect(fleet.unitsByWorker.flat().map((unit) => unit.unitId)).toEqual([
      ...files.map((file) => `file::firefox::${file}`),
      ...files.map((file) => `file::web::${file}`),
    ]);
  });
});

function serialPairs(target: ResolvedTarget): TestTargetPair[] {
  return ['step 1', 'step 2'].map((title, declarationIndex) =>
    makePair(makeTest('tests/a.e2e.ts', title, { declarationIndex, serialId: 'tests/a.e2e.ts::wizard' }), target),
  );
}

function memberRecord(pairs: readonly TestTargetPair[], attemptIndex: number, memberIndex: number, status: 'passed' | 'failed'): SerialMemberRecord {
  return {
    id: `group-attempt-${attemptIndex}:member:${memberIndex}`,
    index: memberIndex,
    testId: pairs[memberIndex]!.test.id,
    status,
    startedAt: '2026-01-01T00:00:00.000Z',
    durationMs: 1,
    steps: [],
    ...(status === 'failed' ? { error: FAILED_ATTEMPT.error! } : {}),
    secondaryErrors: [],
  };
}

function groupRun(pairs: readonly TestTargetPair[], index: number, statuses: readonly ('passed' | 'failed')[]): SerialAttemptRecord {
  const failed = statuses.includes('failed');
  return {
    id: `group-attempt-${index}`,
    cutRetry: false,
    index,
    status: failed ? 'failed' : 'passed',
    startedAt: '2026-01-01T00:00:00.000Z',
    durationMs: 5,
    members: statuses.map((status, memberIndex) => memberRecord(pairs, index, memberIndex, status)),
    artifacts: [],
    ...(failed ? { error: FAILED_ATTEMPT.error! } : {}),
    secondaryErrors: [],
    cleanup: 'complete',
  };
}

async function runForcedInterrupt(pairs: TestTargetPair[], target: ResolvedTarget, fleet: FakeFleet): Promise<Collected> {
  const interrupt = new AbortController();
  const force = new AbortController();
  const aborting = fleet.waitForHang().then(async () => {
    interrupt.abort();
    await fleet.waitForControl('interrupt');
    force.abort();
  });
  const collected = await run(
    makeSelection([{ target, pairs }]),
    makeCollection(['tests/a.e2e.ts'], pairs),
    fleet,
    { workers: 1, interruptSignal: interrupt.signal, forceSignal: force.signal, interruptGraceMs: 30_000 },
  );
  await aborting;
  return collected;
}

describe('scheduler fault handling', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('synthesizes results and a run error when a worker dies mid-unit', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['first', 'second'].map((name, index) =>
      makePair(makeTest('tests/a.e2e.ts', name, { declarationIndex: index }), target),
    );
    const fleet = new FakeFleet({ crashOn: ['file::web::tests/a.e2e.ts'] });

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(['tests/a.e2e.ts'], pairs),
      fleet,
      { workers: 1 },
    );

    expect(collected.runErrors).toHaveLength(1);
    expect(collected.runErrors[0]!.error.code).toBe('WORKER_EXIT');
    const running = collected.results.find((result) => result.test.title === 'first')!;
    expect(running.status).toBe('failed');
    expect(running.attempts[0]!.error?.code).toBe('WORKER_CRASH');
    const notStarted = collected.results.find((result) => result.test.title === 'second')!;
    expect(notStarted.status).toBe('skipped');
    expect(notStarted.skip?.cause).toBe('infrastructure-unavailable');
  });

  it('kills a worker that stops answering past an attempt deadline, keeps prior attempts, times the test out, and runs the rest of its file on a fresh worker', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['spins', 'next', 'last'].map((name, index) =>
      makePair(makeTest('tests/a.e2e.ts', name, { declarationIndex: index }), target),
    );
    const fleet = new FakeFleet({ overrun: { 'tests/a.e2e.ts::spins': 'blocked' }, attemptsBeforeOverrun: [FAILED_ATTEMPT] });

    vi.useFakeTimers();
    const running = run(
      makeSelection([{ target, pairs }]),
      makeCollection(['tests/a.e2e.ts'], pairs),
      fleet,
      { workers: 1 },
    );
    await vi.runAllTimersAsync();
    const collected = await running;

    expect(collected.runErrors).toEqual([]);
    expect(collected.results.map((result) => [result.test.title, result.status])).toEqual([
      ['spins', 'timed-out'],
      ['next', 'passed'],
      ['last', 'passed'],
    ]);
    expect(collected.results[0]!.attempts.map((attempt) => [attempt.index, attempt.status, attempt.error?.code, attempt.cleanup])).toEqual([
      [0, 'failed', 'ERROR', 'complete'],
      [1, 'timed-out', 'TEST_TIMEOUT', 'forced'],
    ]);
    expect(fleet.controlMessages).toContain('ping');
    expect(fleet.unitsByWorker.map((units) => units.flatMap((unit) => unit.pairs.map((pair) => pair.test.title)))).toEqual([
      ['spins', 'next', 'last'],
      ['next', 'last'],
    ]);
  });

  it('skips the rest of a hung file when its target failed while the worker hung', async () => {
    const target = makeTarget('web', 0);
    const pairs = [
      makePair(makeTest('tests/a.e2e.ts', 'spins'), target),
      makePair(makeTest('tests/a.e2e.ts', 'next', { declarationIndex: 1 }), target),
      makePair(makeTest('tests/b.e2e.ts', 'other'), target),
    ];
    const fleet = new FakeFleet({ overrun: { 'tests/a.e2e.ts::spins': 'blocked' }, failInitFrom: 1 });

    vi.useFakeTimers();
    const running = run(
      makeSelection([{ target, pairs }]),
      makeCollection(['tests/a.e2e.ts', 'tests/b.e2e.ts'], pairs),
      fleet,
      { workers: 2 },
    );
    await vi.runAllTimersAsync();
    const collected = await running;

    expect(collected.runErrors.map((runError) => runError.error.code)).toEqual(['WORKER_INIT_FAILED']);
    expect(
      collected.results.map((result) => [result.test.title, result.status, result.skip?.reason]).toSorted(([a], [b]) => (a ?? '').localeCompare(b ?? '')),
    ).toEqual([
      ['next', 'skipped', 'worker process failed to start'],
      ['other', 'skipped', 'worker process failed to start'],
      ['spins', 'timed-out', undefined],
    ]);
  });

  it('leaves a worker that answers its pings to finish an attempt past its deadline', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['tears down slowly', 'next'].map((name, index) =>
      makePair(makeTest('tests/a.e2e.ts', name, { declarationIndex: index }), target),
    );
    const fleet = new FakeFleet({
      overrun: { 'tests/a.e2e.ts::tears down slowly': 'slow-teardown' },
      status: { 'tests/a.e2e.ts::tears down slowly': 'timed-out' },
    });

    vi.useFakeTimers();
    const running = run(
      makeSelection([{ target, pairs }]),
      makeCollection(['tests/a.e2e.ts'], pairs),
      fleet,
      { workers: 1 },
    );
    await vi.runAllTimersAsync();
    const collected = await running;

    expect(collected.results.map((result) => [result.test.title, result.status])).toEqual([
      ['tears down slowly', 'timed-out'],
      ['next', 'passed'],
    ]);
    expect(fleet.controlMessages.filter((type) => type === 'ping').length).toBeGreaterThan(1);
    expect(fleet.spawned).toHaveLength(1);
  });

  it('reports a fatal error once and not the kill that follows it', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['first', 'second'].map((name, index) =>
      makePair(makeTest('tests/a.e2e.ts', name, { declarationIndex: index }), target),
    );
    const fleet = new FakeFleet({ fatalOn: ['file::web::tests/a.e2e.ts'] });

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(['tests/a.e2e.ts'], pairs),
      fleet,
      { workers: 1 },
    );

    expect(collected.runErrors.map((error) => error.error.message)).toEqual(['engine exploded']);
    expect(collected.results.map((result) => [result.status, result.skip?.cause])).toEqual([
      ['skipped', 'infrastructure-unavailable'],
      ['skipped', 'infrastructure-unavailable'],
    ]);
  });

  it('fails a test whose compact result is missing an attempt, even when the killed worker already sent the rest of its unit', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['retried', 'next'].map((name, index) =>
      makePair(makeTest('tests/a.e2e.ts', name, { declarationIndex: index }), target),
    );
    const fleet = new FakeFleet({
      lostAttempt: { testId: 'tests/a.e2e.ts::retried', lost: FAILED_ATTEMPT, delivered: PASSED_RETRY },
      killExitMs: 20,
    });

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs }]), makeCollection(['tests/a.e2e.ts'], pairs), fleet, { workers: 1 });
    await vi.runAllTimersAsync();
    const collected = await running;

    expect(collected.runErrors.map((runError) => runError.error.code)).toEqual(['WORKER_PROTOCOL']);
    expect(fleet.killed).toEqual([0]);
    expect(collected.results.map((result) => [result.test.title, result.status, result.skip?.cause])).toEqual([
      ['retried', 'failed', undefined],
      ['next', 'skipped', 'infrastructure-unavailable'],
    ]);
    expect(collected.results[0]!.attempts.map((attempt) => [attempt.index, attempt.status, attempt.error?.code])).toEqual([
      [1, 'passed', undefined],
      [0, 'failed', 'WORKER_CRASH'],
    ]);
  });

  it('fails a test whose compact result is missing an attempt while the run is being interrupted', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['retried', 'next'].map((name, index) =>
      makePair(makeTest('tests/a.e2e.ts', name, { declarationIndex: index }), target),
    );
    const interrupt = new AbortController();
    const fleet = new FakeFleet({
      lostAttempt: { testId: 'tests/a.e2e.ts::retried', lost: FAILED_ATTEMPT, delivered: PASSED_RETRY },
      unitMs: 20,
    });

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs }]), makeCollection(['tests/a.e2e.ts'], pairs), fleet, { workers: 1, interruptSignal: interrupt.signal });
    await vi.advanceTimersByTimeAsync(10);
    interrupt.abort();
    await vi.runAllTimersAsync();
    const collected = await running;

    expect(fleet.controlMessages).toContain('interrupt');
    expect(collected.runErrors.map((runError) => runError.error.code)).toEqual(['WORKER_PROTOCOL']);
    expect(collected.results.map((result) => [result.test.title, result.status, result.skip?.reason])).toEqual([
      ['retried', 'failed', undefined],
      ['next', 'skipped', 'run interrupted before execution'],
    ]);
  });

  it('records a boot failure once, skips remaining units, and stops spawning after the retry budget', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['a', 'b', 'c', 'd'].map((name) =>
      makePair(makeTest(`tests/${name}.e2e.ts`, name), target),
    );
    const fleet = new FakeFleet({ failInit: ['web'] });

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(
        pairs.map((pair) => pair.test.file),
        pairs,
      ),
      fleet,
      { workers: 4 },
    );

    expect(collected.runErrors.map((error) => error.error.code)).toEqual(['WORKER_INIT_FAILED']);
    expect(collected.results).toHaveLength(4);
    for (const result of collected.results) expect(result.status).toBe('skipped');
    expect(fleet.spawned.length).toBeLessThanOrEqual(5);
  });

  it('dispatches no unit to an idle worker that reported a fatal error and has not exited yet', async () => {
    const target = makeTarget('web', 0);
    const setups = ['first', 'second'].map((name) =>
      makePair(makeTest(`tests/${name}.setup.e2e.ts`, name, { kind: 'setup', sessions: [name], id: `setup::${name}` }), target),
    );
    const ordinary = makePair(makeTest('tests/a.e2e.ts', 'a'), target);
    const pairs = [...setups, ordinary];
    const fleet = new FakeFleet({
      fatalWhenIdle: { afterUnit: 'setup::web::setup::first', delayMs: 5 },
      unitMsById: { 'setup::web::setup::second': 10 },
      killExitMs: 20,
    });

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, { workers: 2 });
    await vi.runAllTimersAsync();
    const collected = await running;

    expect(fleet.killed).toEqual([0]);
    const result = collected.results.find((entry) => entry.test.id === ordinary.test.id);
    expect([result?.status, result?.skip?.reason]).toEqual(['passed', undefined]);
    expect(collected.runErrors.map((entry) => entry.error.message)).toEqual(['stray exception']);
  });

  it('dispatches no unit to a worker that reported a fatal error and then finished its unit', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['a', 'b'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const fleet = new FakeFleet({ fatalBeforeDone: ['file::web::tests/a.e2e.ts'], killExitMs: 20 });

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs }]), makeCollection(pairs.map((pair) => pair.test.file), pairs), fleet, { workers: 1 });
    await vi.runAllTimersAsync();
    const collected = await running;

    expect(fleet.killed).toEqual([0]);
    expect(collected.results.map((result) => [result.test.title, result.status, result.skip?.reason])).toEqual([
      ['a', 'passed', undefined],
      ['b', 'passed', undefined],
    ]);
  });

  it('dispatches no unit to a worker that reported a fatal error and then became ready', async () => {
    const target = makeTarget('web', 0);
    const pair = makePair(makeTest('tests/a.e2e.ts', 'a'), target);
    const fleet = new FakeFleet({ fatalBeforeReadyBelow: 1, killExitMs: 20 });

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs: [pair] }]), makeCollection([pair.test.file], [pair]), fleet, { workers: 1 });
    await vi.runAllTimersAsync();
    const collected = await running;

    expect(fleet.killed).toEqual([0]);
    expect(fleet.spawned).toHaveLength(2);
    expect(collected.results.map((result) => [result.status, result.skip?.reason])).toEqual([['passed', undefined]]);
  });

  it('fails the target when its workers keep reporting a fatal error before becoming ready', async () => {
    const target = makeTarget('web', 0);
    const pair = makePair(makeTest('tests/a.e2e.ts', 'a'), target);
    const fleet = new FakeFleet({ fatalBeforeReadyBelow: 2, killExitMs: 20 });

    vi.useFakeTimers();
    const running = run(makeSelection([{ target, pairs: [pair] }]), makeCollection([pair.test.file], [pair]), fleet, { workers: 1 });
    await vi.runAllTimersAsync();
    const collected = await running;

    expect(fleet.spawned).toHaveLength(2);
    expect(collected.runErrors.map((error) => error.error.code)).toEqual(['ERROR', 'ERROR', 'WORKER_INIT_FAILED']);
    expect(collected.results.map((result) => [result.status, result.skip?.cause])).toEqual([['skipped', 'infrastructure-unavailable']]);
  });

  it('fails a target whose worker dies holding a setup unit, without deadlocking', async () => {
    const target = makeTarget('web', 0);
    const setup = makePair(
      makeTest('tests/setup.e2e.ts', 'login', {
        kind: 'setup',
        sessions: ['user'],
        id: 'setup::user',
      }),
      target,
    );
    const gated = ['a', 'b'].map((name) =>
      makePair(makeTest(`tests/${name}.e2e.ts`, name), target, {
        options: { ...defaultOptions, session: 'user' },
      }),
    );
    const pairs = [setup, ...gated];
    const fleet = new FakeFleet({ failInit: ['web'] });

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(
        pairs.map((pair) => pair.test.file),
        pairs,
      ),
      fleet,
      { workers: 2 },
    );

    expect(collected.results).toHaveLength(3);
    for (const result of collected.results) expect(result.status).toBe('skipped');
    expect(collected.results.map((result) => result.test.id)).toContain('setup::user');
    expect(collected.runErrors.some((error) => error.error.code === 'WORKER_INIT_FAILED')).toBe(true);
  });

  it('a forced interrupt tears busy workers down at once instead of waiting out the grace', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['a', 'b'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const fleet = new FakeFleet({ hangOn: ['file::web::tests/a.e2e.ts', 'file::web::tests/b.e2e.ts'] });
    const interrupt = new AbortController();
    const force = new AbortController();
    const aborting = fleet.waitForHang(2).then(async () => {
      interrupt.abort();
      await fleet.waitForControl('interrupt', 2);
      force.abort();
    });

    const started = Date.now();
    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(pairs.map((pair) => pair.test.file), pairs),
      fleet,
      { workers: 2, interruptSignal: interrupt.signal, forceSignal: force.signal, interruptGraceMs: 30_000 },
    );
    await aborting;

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(fleet.controlMessages).toContain('interrupt');
    expect(fleet.controlMessages).toContain('terminate');
    expect(collected.results.map((result) => result.status).toSorted()).toEqual(['skipped', 'skipped']);
    expect(collected.runErrors).toEqual([]);
  });

  it('a forced interrupt keeps the attempts a test finished and their retry verdict', async () => {
    const target = makeTarget('web', 0);
    const pairs = [makePair(makeTest('tests/a.e2e.ts', 'a'), target)];
    const finished = [FAILED_ATTEMPT, PASSED_RETRY];
    const fleet = new FakeFleet({ hangOn: ['file::web::tests/a.e2e.ts'], attemptsBeforeHang: finished });
    const collected = await runForcedInterrupt(pairs, target, fleet);

    expect(collected.results).toHaveLength(1);
    expect(collected.results[0]!.status).toBe('flaky');
    expect(collected.results[0]!.attempts).toEqual(finished);
  });

  it('a forced interrupt keeps the group attempts a serial group finished and their retry verdict', async () => {
    const target = makeTarget('web', 0);
    const pairs = serialPairs(target);
    const runs = [groupRun(pairs, 0, ['passed', 'failed']), groupRun(pairs, 1, ['passed', 'passed'])];
    const fleet = new FakeFleet({ hangOn: ['file::web::tests/a.e2e.ts'], serialRunsBeforeHang: runs });
    const collected = await runForcedInterrupt(pairs, target, fleet);

    expect(collected.serialGroups).toHaveLength(1);
    expect(collected.serialGroups[0]!.status).toBe('flaky');
    expect(collected.serialGroups[0]!.attempts).toEqual(runs);
    expect(collected.results.map((result) => result.status)).toEqual(['flaky', 'flaky']);
  });

  it('a forced interrupt mid group attempt keeps the members that attempt finished', async () => {
    const target = makeTarget('web', 0);
    const pairs = serialPairs(target);
    const finished = memberRecord(pairs, 0, 0, 'passed');
    const fleet = new FakeFleet({ hangOn: ['file::web::tests/a.e2e.ts'], serialMembersBeforeHang: [finished] });
    const collected = await runForcedInterrupt(pairs, target, fleet);

    const group = collected.serialGroups[0]!;
    expect(group.status).toBe('interrupted');
    expect(group.attempts.map((attempt) => attempt.status)).toEqual(['interrupted']);
    expect(group.attempts[0]!.members[0]).toEqual(finished);
    expect(group.attempts[0]!.members[1]!.status).toBe('skipped');
    expect(collected.results.map((result) => result.status)).toEqual(['passed', 'skipped']);
  });

  it('records a crash after a serial group finished its last attempt on that attempt', async () => {
    const target = makeTarget('web', 0);
    const pairs = serialPairs(target);
    const passed = groupRun(pairs, 0, ['passed', 'passed']);
    const fleet = new FakeFleet({ hangOn: ['file::web::tests/a.e2e.ts'], serialRunsBeforeHang: [passed], exitInsteadOfHang: true });
    const collected = await run(makeSelection([{ target, pairs }]), makeCollection(['tests/a.e2e.ts'], pairs), fleet, { workers: 1 });

    const group = collected.serialGroups[0]!;
    expect(group.status).toBe('passed');
    expect(group.attempts).toHaveLength(1);
    expect(group.attempts[0]!.cleanup).toBe('forced');
    expect(group.attempts[0]!.secondaryErrors.map((error) => error.code)).toEqual(['WORKER_CRASH']);
    expect(collected.results.map((result) => result.status)).toEqual(['passed', 'passed']);
    expect(collected.runErrors.map((runError) => runError.error.code)).toEqual(['WORKER_EXIT']);
  });

  it('settles members from the group record when the worker dies before their results', async () => {
    const target = makeTarget('web', 0);
    const pairs = serialPairs(target);
    const passed = groupRun(pairs, 0, ['passed', 'passed']);
    const fleet = new FakeFleet({ hangOn: ['file::web::tests/a.e2e.ts'], serialRunsBeforeHang: [passed], serialGroupBeforeHang: true, exitInsteadOfHang: true });
    const collected = await run(makeSelection([{ target, pairs }]), makeCollection(['tests/a.e2e.ts'], pairs), fleet, { workers: 1 });

    expect(collected.serialGroups.map((group) => group.status)).toEqual(['passed']);
    expect(collected.results.map((result) => [result.status, result.serialGroupId])).toEqual([
      ['passed', collected.serialGroups[0]!.id],
      ['passed', collected.serialGroups[0]!.id],
    ]);
    expect(collected.runErrors.map((runError) => runError.error.code)).toEqual(['WORKER_EXIT']);
  });

  it('a worker that exits on its own during the interrupt grace crashes the test it was running', async () => {
    const target = makeTarget('web', 0);
    const pairs = [makePair(makeTest('tests/a.e2e.ts', 'a'), target)];
    const fleet = new FakeFleet({
      hangOn: ['file::web::tests/a.e2e.ts'],
      attemptsBeforeHang: [FAILED_ATTEMPT],
      exitDuringNextAttemptOnInterrupt: true,
    });
    const interrupt = new AbortController();
    const aborting = fleet.waitForHang().then(() => interrupt.abort());

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(['tests/a.e2e.ts'], pairs),
      fleet,
      { workers: 1, interruptSignal: interrupt.signal, interruptGraceMs: 30_000 },
    );
    await aborting;

    expect(collected.runErrors.map((runError) => runError.error.code)).toEqual(['WORKER_EXIT']);
    expect(collected.results).toHaveLength(1);
    expect(collected.results[0]!.status).toBe('failed');
    expect(collected.results[0]!.attempts.map((attempt) => [attempt.index, attempt.error?.code])).toEqual([
      [0, FAILED_ATTEMPT.error!.code],
      [1, 'WORKER_CRASH'],
    ]);
  });

  it.each(['SIGKILL', 'SIGTERM'] as const)(
    'treats a worker killed by %s during an external interrupt as interrupted, with no WORKER_EXIT or WORKER_CRASH',
    async (signal) => {
      const target = makeTarget('web', 0);
      const pairs = [makePair(makeTest('tests/a.e2e.ts', 'a'), target)];
      const fleet = new FakeFleet({
        hangOn: ['file::web::tests/a.e2e.ts'],
        startAttemptBeforeHang: true,
        signalOnInterrupt: signal,
      });
      const interrupt = new AbortController();
      const aborting = fleet.waitForHang().then(() => interrupt.abort());

      const collected = await run(
        makeSelection([{ target, pairs }]),
        makeCollection(['tests/a.e2e.ts'], pairs),
        fleet,
        { workers: 1, interruptSignal: interrupt.signal, interruptGraceMs: 30_000 },
      );
      await aborting;

      expect(collected.runErrors).toEqual([]);
      expect(collected.results).toHaveLength(1);
      expect(collected.results[0]!.status).toBe('skipped');
      expect(collected.results[0]!.skip?.reason).toBe('run interrupted before execution');
    },
  );

  it('still reports WORKER_EXIT when a worker dies of SIGKILL after an internal run abort without external cancellation', async () => {
    const target = makeTarget('web', 0);
    const pairs = [makePair(makeTest('tests/a.e2e.ts', 'a'), target)];
    const fleet = new FakeFleet({
      hangOn: ['file::web::tests/a.e2e.ts'],
      startAttemptBeforeHang: true,
      signalOnInterrupt: 'SIGKILL',
    });
    const internalAbort = new AbortController();
    const externalInterrupt = new AbortController();
    const aborting = fleet.waitForHang().then(() => internalAbort.abort());

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(['tests/a.e2e.ts'], pairs),
      fleet,
      {
        workers: 1,
        interruptSignal: internalAbort.signal,
        externalInterruptSignal: externalInterrupt.signal,
        interruptGraceMs: 30_000,
      },
    );
    await aborting;

    expect(collected.runErrors.map((runError) => runError.error.code)).toEqual(['WORKER_EXIT']);
    expect(collected.results).toHaveLength(1);
    expect(collected.results[0]!.status).toBe('failed');
    expect(collected.results[0]!.attempts[0]!.error?.code).toBe('WORKER_CRASH');
  });

  it('kills a worker that ignores a forced interrupt once the force budget is spent', async () => {
    const target = makeTarget('web', 0);
    const pairs = [makePair(makeTest('tests/a.e2e.ts', 'a'), target)];
    const fleet = new FakeFleet({ hangOn: ['file::web::tests/a.e2e.ts'], ignoreTerminate: true });
    const interrupt = new AbortController();
    const force = new AbortController();
    const aborting = fleet.waitForHang().then(async () => {
      interrupt.abort();
      await fleet.waitForControl('interrupt');
      force.abort();
    });

    const started = Date.now();
    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(['tests/a.e2e.ts'], pairs),
      fleet,
      { workers: 1, interruptSignal: interrupt.signal, forceSignal: force.signal, interruptGraceMs: 30_000, forceGraceMs: 100 },
    );
    await aborting;

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(fleet.live).toBe(0);
    expect(collected.results.map((result) => result.status)).toEqual(['skipped']);
  });

  it('terminates when interrupted while workers are still starting, reporting each unit once and no init failure', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['a', 'b'].map((name) =>
      makePair(makeTest(`tests/${name}.e2e.ts`, name), target),
    );
    const fleet = new FakeFleet({ neverReady: ['web'] });
    const controller = new AbortController();
    const aborting = fleet.waitForSpawn(2).then(() => controller.abort());

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(
        pairs.map((pair) => pair.test.file),
        pairs,
      ),
      fleet,
      { workers: 2, interruptSignal: controller.signal },
    );
    await aborting;

    expect(fleet.spawned).toHaveLength(2);
    expect(fleet.unitsByWorker.flat()).toHaveLength(0);
    expect(collected.results.map((result) => [result.test.title, result.status, result.skip?.reason]).toSorted(([a], [b]) => (a ?? '').localeCompare(b ?? ''))).toEqual([
      ['a', 'skipped', 'run interrupted before execution'],
      ['b', 'skipped', 'run interrupted before execution'],
    ]);
    expect(fleet.interruptSkips).toEqual([undefined, undefined]);
    expect(collected.runErrors).toEqual([]);
  });

  it('takes workers a Ctrl-C killed while they were still loading for the interrupt it is, not a boot failure', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['a', 'b'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const fleet = new FakeFleet({ signalledInit: { workers: 2, signal: 'SIGINT' } });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20);

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(
        pairs.map((pair) => pair.test.file),
        pairs,
      ),
      fleet,
      { workers: 2, interruptSignal: controller.signal },
    );
    clearTimeout(timer);

    expect(collected.runErrors).toEqual([]);
    expect(collected.results.map((result) => [result.test.title, result.status, result.skip?.reason]).toSorted(([a], [b]) => (a ?? '').localeCompare(b ?? ''))).toEqual([
      ['a', 'skipped', 'run interrupted before execution'],
      ['b', 'skipped', 'run interrupted before execution'],
    ]);
  });

  it('still fails a target whose every worker dies of SIGTERM while loading when no interrupt comes', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['a', 'b'].map((name) => makePair(makeTest(`tests/${name}.e2e.ts`, name), target));
    const fleet = new FakeFleet({ signalledInit: { workers: 50, signal: 'SIGTERM' } });

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(
        pairs.map((pair) => pair.test.file),
        pairs,
      ),
      fleet,
      { workers: 2 },
    );

    expect(collected.runErrors.map((error) => error.error.code)).toEqual(['WORKER_INIT_FAILED']);
    expect(collected.results.map((result) => result.status)).toEqual(['skipped', 'skipped']);
    expect(fleet.spawned.length).toBeLessThanOrEqual(5);
  });

  it('a plain interrupt reports the queued units it cancels, so a rerun can pick them up', async () => {
    const target = makeTarget('web', 0);
    const pairs = ['running', 'queued', 'queued-too'].map((name) =>
      makePair(makeTest(`tests/${name}.e2e.ts`, name), target),
    );
    const fleet = new FakeFleet({ hangOn: ['file::web::tests/running.e2e.ts'] });
    const controller = new AbortController();
    const aborting = fleet.waitForHang().then(() => controller.abort());

    const collected = await run(
      makeSelection([{ target, pairs }]),
      makeCollection(
        pairs.map((pair) => pair.test.file),
        pairs,
      ),
      fleet,
      { workers: 1, interruptSignal: controller.signal, interruptGraceMs: 10 },
    );
    await aborting;

    expect(fleet.unitsByWorker.flat().map((unit) => unit.unitId)).toEqual(['file::web::tests/running.e2e.ts']);
    expect(collected.results.map((result) => [result.test.title, result.status, result.skip?.cause])).toEqual([
      ['queued', 'skipped', 'infrastructure-unavailable'],
      ['queued-too', 'skipped', 'infrastructure-unavailable'],
      ['running', 'skipped', 'infrastructure-unavailable'],
    ]);
    expect(collected.runErrors).toEqual([]);
  });

  it('reports non-run pairs once without dispatching when the signal is already aborted', async () => {
    const target = makeTarget('web', 0);
    const skipped = makePair(makeTest('tests/a.e2e.ts', 'skipped', { id: 'skip-me' }), target, {
      disposition: 'skip',
      skip: { cause: 'explicit', reason: 'test.skip' },
    });
    const filtered = makePair(makeTest('tests/a.e2e.ts', 'filtered', { id: 'filter-me' }), target, {
      disposition: 'filtered',
      skip: undefined,
    });
    const queued = makePair(makeTest('tests/b.e2e.ts', 'queued'), target);
    const fleet = new FakeFleet();
    const controller = new AbortController();
    controller.abort();

    const collected = await run(
      makeSelection([{ target, pairs: [skipped, filtered, queued] }]),
      makeCollection(['tests/a.e2e.ts', 'tests/b.e2e.ts'], [skipped, filtered, queued]),
      fleet,
      { workers: 2, interruptSignal: controller.signal },
    );

    expect(fleet.spawned).toHaveLength(0);
    expect(collected.results.map((result) => [result.test.id, result.selected, result.status, result.skip])).toEqual([
      ['skip-me', true, 'skipped', { cause: 'explicit', reason: 'test.skip' }],
      ['filter-me', false, 'skipped', { cause: 'filtered', reason: 'not selected' }],
      ['tests/b.e2e.ts::queued', true, 'skipped', { cause: 'infrastructure-unavailable', reason: 'run interrupted before execution' }],
    ]);
    expect(collected.runErrors).toEqual([]);
  });
});
