import path from 'node:path';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { classifyError, ConfigurationError, E2EError, recordedText, serializeError, TestError, TestTimeoutError, withHint, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { attemptStep, isRuntimeSkip, recordTeardownThrow, type CaughtRuntimeSkip } from '../internal/skip.ts';
import { lateExpectedFailureError } from '../internal/expected-failure.ts';
import { settleExpectedFailure } from './expected-failure.ts';
import type { ExecutorAttempt } from '@e2e-dev/core/lib/agent/executor';
import { isModelUnreachable } from '@e2e-dev/core/lib/agent/error';
import { withAiTraceScope } from '@e2e-dev/core/lib/internal/ai-trace';
import { resultId, timestamp, uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import { abortError, cancelledError, Deadline, waitAtMost, withAbort, withTimeout } from '@e2e-dev/core/lib/internal/time';
import { storedRecordingsFor, type StoredRecordings } from '@e2e-dev/core/lib/cache/rekeyed';
import { inLoadOf } from '../collect/collect-file.ts';
import type { ModuleRegistration, RegisteredTest } from '../collect/registry.ts';
import { consumedSessions, pairRecordings, type TestTargetPair } from '../collect/select.ts';
import type { ArtifactStore } from '../types/artifacts.ts';
import { createAttemptArtifacts, writeAppLogFile } from './artifacts.ts';
import { attemptSegments, resultSegment } from './result-paths.ts';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { AttemptTimeout } from './attempt-timeout.ts';
import { planAttemptFixtures, WorkerFixturePool } from './fixture-pool.ts';
import { captureFailureEvidence } from './failure-evidence.ts';
import { createFixtures } from './fixtures.ts';
import { routeDownloads } from '@e2e-dev/core/lib/run/downloads';
import type { ServicesForTarget } from './services.ts';
import { createLaunch } from './test-launch.ts';
import { testArtifacts, WrittenScreenshots } from './screenshots.ts';
import { failsOnAppError, requireAppErrors, uncaughtAppErrorFailure } from './app-errors.ts';
import { insideAttempt, publishAttempt } from '../expect/attempt.ts';
import { PollScope, runInPollScope } from '../expect/poll-scope.ts';
import { SoftFailures } from '../expect/soft.ts';
import { preloadVitestExpectIfNeeded } from '../expect/vitest-expect.ts';
import { preloadAgentIfNeeded } from '@e2e-dev/core/lib/run/client';
import { findRegistered, RealmManager, runHook, type FileRef, type Realm } from './realm.ts';
import { SuiteHooks, type SuiteHooksContext } from './suite-hooks.ts';
import type {
  AttemptRecord,
  ResultRecord,
  RunError,
  SerialGroupRecord,
  SerialMemberRecord,
} from './records.ts';
import { isFailedStatus, keepsTrace, type SerialAttemptRecord } from './records.ts';
import { traceScreen } from '@e2e-dev/core/lib/run/step-screens';
import { runWithRetries } from './retry.ts';
import { ContextRecordings } from './context-recordings.ts';
import { AttemptGuestSessions } from './guests.ts';
import { runSerialUnit, type SerialAttemptStart, type SerialHost, type SharedSerialSession } from './serial.ts';
import { interruptedInPhase, interruptedSkip, pairKey, unitResult, unstartedResult } from './units.ts';
import { carriedSecrets, processSecrets, redactForSession, sessionLedger, staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import { replayIdentity, targetIdentity } from '@e2e-dev/core/lib/run/sessions';
import { SessionStaging, type SessionStore } from './sessions.ts';
import { isOwnStep, StepRecorder, type StepHoldRequest, type StepRecord } from '@e2e-dev/core/lib/run/steps';
import { reportProgress, type StepProgress } from './records.ts';
import { holdAttemptSteps, readHeldScreen, type AttemptHolds, type HoldReads, type StepHold } from './step-hold.ts';
import type { HeldTestTools } from './worker/held-test-tools.ts';
import { ModelAdapters } from '@e2e-dev/core/lib/run/model-adapters';
import { videoDisposition, type AttemptRecordings, type RecordingSource } from './recording-modes.ts';
import { EngineHost, type EngineHostOptions } from '@e2e-dev/core/lib/run/engine-host';

export interface ExecutionEvents {
  onResult?: (result: ResultRecord) => void;
  onSerialGroup?: (group: SerialGroupRecord) => void;
  onAttemptStart?: (pair: TestTargetPair, attemptIndex: number) => void;
  onAttempt?: (pair: TestTargetPair, attempt: AttemptRecord) => void;
  onSerialMember?: (groupId: string, attempt: SerialAttemptStart, member: SerialMemberRecord) => void;
  onSerialAttempt?: (groupId: string, attempt: SerialAttemptRecord) => void;
  onPairStart?: (pair: TestTargetPair) => void;
  onProgress?: (pair: TestTargetPair, progress: StepProgress) => void;
  onAttemptDeadline?: (
    pair: TestTargetPair,
    attempt: { readonly index: number; readonly id: string; readonly startedAt: string; readonly timeoutMs: number; readonly remainingMs?: number },
  ) => void;
  onAttemptEnd?: () => void;
  onRunAbort?: (error: RunError) => void;
  onWorkerFixtureError?: (error: RunError) => void | Promise<void>;
}

type ExecutorHold = {
  readonly ask: (
    step: StepHold,
    signal: AbortSignal,
    reads: HoldReads,
    tools: HeldTestTools,
  ) => Promise<void>;
  readonly steps: boolean;
};

export interface TargetExecutorOptions extends Omit<EngineHostOptions, 'services'> {
  readonly onTargetNotice?: (message: string) => void;
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly runId: string;
  readonly sessionStore: SessionStore;
  readonly servicesForTarget: ServicesForTarget;
  readonly noticeLabel?: string;
  readonly artifactsRoot: string;
  readonly rerunDir?: string | undefined;
  readonly isolated: boolean;
  readonly hold?: ExecutorHold | undefined;
  readonly beforePair?: (() => Promise<void>) | undefined;
  readonly events?: ExecutionEvents;
  readonly inMemory?: InMemoryAttempts | undefined;
}

export interface InMemoryAttempts {
  readonly file: string;
  readonly agents?: ResolvedConfig['agents'] | undefined;
}

type AttemptPhase = 'launch' | 'beforeEach' | 'body' | 'afterEach';

export type AttemptContext =
  | { readonly kind: 'ordinary' }
  | { readonly kind: 'setup'; readonly staging: SessionStaging }
  | { readonly kind: 'serial'; readonly shared: SharedSerialSession; readonly memberId: string };

export function classifyAttemptStatus(
  failure: { readonly code: string },
  timedOut: boolean,
  interrupted: boolean,
): 'failed' | 'timed-out' | 'interrupted' {
  if (interrupted && !timedOut) return 'interrupted';
  if (timedOut || failure.code === 'TEST_TIMEOUT') {
    return 'timed-out';
  }
  return 'failed';
}

export function createTestScopes(options: Omit<SuiteHooksContext, 'workerFixtures'> & Pick<EngineHostOptions, 'debug'>) {
  const { config, target, runErrors, debug } = options;
  const workerFixtures = new WorkerFixturePool(target, options.services);
  const suiteHooks = new SuiteHooks({ ...options, workerFixtures });
  const realms = new RealmManager({
    targetName: target.name,
    suiteHooks,
    timeout: config.timeout,
    cleanupTimeout: config.cleanupTimeout,
    runErrors,
    redactTitle: staticSecretLedger(config.allSecrets).redact,
    activeConfig: config,
    ...(debug === undefined ? {} : { debug }),
  });
  return { workerFixtures, suiteHooks, realms };
}

export class TargetExecutor implements SerialHost {
  engine: EngineHost;
  readonly target: ResolvedTarget;
  readonly interruptSignal: AbortSignal;
  readonly runId: string;
  readonly runErrors: RunError[] = [];
  private readonly config: ResolvedConfig;
  private readonly services: Readonly<Record<string, unknown>>;

  get artifactStore(): ArtifactStore | undefined {
    return this.config.artifactStore;
  }
  readonly artifactsRoot: string;
  readonly rerunDir: string | undefined;
  readonly realms: RealmManager;
  readonly workerFixtures: WorkerFixturePool;
  private readonly suiteHooks: SuiteHooks;
  private activeGuests: AttemptGuestSessions | undefined;

  private strayFailure: ((cause: unknown) => void) | undefined;
  private lastAttemptTestId: string | undefined;
  private readonly models: ModelAdapters;
  private readonly storedRecordings: StoredRecordings | undefined;
  private readonly writtenScreenshots: WrittenScreenshots;

  constructor(private readonly options: TargetExecutorOptions) {
    this.config = options.config;
    this.target = options.target;
    this.runId = options.runId;
    this.interruptSignal = options.interruptSignal;
    this.services = options.servicesForTarget(this.target.name);
    this.engine = this.createEngineHost();
    this.artifactsRoot = options.artifactsRoot;
    this.writtenScreenshots = new WrittenScreenshots(options.artifactsRoot);
    this.rerunDir = options.rerunDir;
    this.models = new ModelAdapters((error) => {
      options.events?.onRunAbort?.({ error: serializeError(error) });
    });
    const scopes = createTestScopes({
      config: this.config, target: this.target, services: this.services, interruptSignal: this.interruptSignal,
      debug: this.engine.debug, runErrors: this.runErrors,
    });
    this.realms = scopes.realms;
    this.suiteHooks = scopes.suiteHooks;
    this.workerFixtures = scopes.workerFixtures;
    this.storedRecordings = storedRecordingsFor(options.config.cache);
  }

  private createEngineHost(): EngineHost {
    const { options } = this;
    return new EngineHost({
      ...options,
      services: this.services,
      onEvent: (event) => options.onEvent?.(event.type === 'notice' && options.noticeLabel !== undefined
        ? { type: 'notice', message: `${options.noticeLabel}: ${event.message}` }
        : event),
    });
  }

  async dispose(options: { readonly reuseSignal?: AbortSignal } = {}): Promise<void> {
    await Promise.all([
      this.activeGuests && waitAtMost(this.activeGuests.closeAll(), this.config.cleanupTimeout),
      this.suiteHooks.tearDownWorkerFixtures(this.options.events?.onWorkerFixtureError).then(() => this.disposeEngine(options)),
    ]);
  }

  private async disposeEngine(options: { readonly reuseSignal?: AbortSignal } = {}): Promise<void> {
    try {
      await this.engine.dispose(options);
    } catch (cause) {
      this.runErrors.push({ error: serializeError(classifyError(cause), { phase: 'cleanup' }) });
    }
  }

  private videoSkipNoticed = false;

  private videoUnavailable(source?: RecordingSource): void {
    const { name, engine } = this.target;
    if (source === 'target' || source === 'test') {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `target "${name}" (engine ${engine.name}) cannot record video: the handle it opened declares no artifacts.startVideo, and the ${source} sets video`);
    }
    if (source !== 'run' || this.videoSkipNoticed) return;
    this.videoSkipNoticed = true;
    const message = `video records only on targets whose engine can record it; target "${name}" (engine ${engine.name}) records no video`;
    if (this.options.onTargetNotice) this.options.onTargetNotice(message);
    else this.options.onEvent?.({ type: 'notice', message });
  }

  async launchSession(plan: { attemptId: string; recordings: AttemptRecordings; session: string | undefined }, artifactsDir: string, signal: AbortSignal, record: Pick<AttemptRecord, 'cleanup' | 'secondaryErrors'>): Promise<TargetSession> {
    if (this.engine.needsReplacement) {
      await this.disposeEngine();
      this.engine = this.createEngineHost();
    }
    const { session } = plan;
    return this.engine.launchSession({
      attemptId: plan.attemptId,
      traced: plan.recordings.trace !== undefined,
      video: plan.recordings.video?.policy,
      onVideoUnavailable: () => this.videoUnavailable(plan.recordings.video?.source),
      session: session === undefined ? undefined : () => this.options.sessionStore.load(session, targetIdentity(this.target)),
    }, artifactsDir, signal, (cause) => {
      record.cleanup = 'failed';
      record.secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: this.config.projectRoot, redact: processSecrets.redact }));
    });
  }

  emit(result: ResultRecord): void {
    this.options.events?.onResult?.(result);
  }

  pairStarted(pair: TestTargetPair): void {
    this.options.events?.onPairStart?.(pair);
  }

  emitSerialGroup(group: SerialGroupRecord): void {
    this.options.events?.onSerialGroup?.(group);
  }

  serialMemberFinished(groupId: string, attempt: SerialAttemptStart, member: SerialMemberRecord): void {
    this.options.events?.onSerialMember?.(groupId, attempt, member);
  }

  serialAttemptFinished(groupId: string, attempt: SerialAttemptRecord): void {
    this.options.events?.onSerialAttempt?.(groupId, attempt);
  }

  strayRejection(cause: unknown): boolean {
    const fail = this.strayFailure;
    if (fail !== undefined) {
      fail(cause);
      return true;
    }
    const testId = this.lastAttemptTestId;
    if (testId === undefined) return false;
    const error = new TestError(
      'UNHANDLED_REJECTION',
      `a promise rejected between tests, most likely left by "${testId}", the last test to finish in this worker: ${classifyError(cause).message}`,
      { cause },
    );
    this.runErrors.push({
      error: serializeError(error, { projectRoot: this.config.projectRoot, redact: (text) => processSecrets.redact(text) }),
    });
    return true;
  }

  async runFileUnit(
    file: FileRef,
    filePairs: readonly TestTargetPair[],
    freshRegistration: ModuleRegistration | undefined,
    keepRealm: boolean,
  ): Promise<void> {
    await preloadVitestExpectIfNeeded();
    const executedSerialUnits = new Set<string>();
    const ordered = filePairs.toSorted((a, b) => a.test.declarationIndex - b.test.declarationIndex);
    let realm: Realm | null =
      freshRegistration === undefined ? null : this.realms.adopt(freshRegistration, file);
    let reusable = realm;
    let failed = false;
    const runErrorsBefore = this.runErrors.length;
    for (const [index, pair] of ordered.entries()) {
      const serialUnitKey =
        pair.test.serialId === undefined ? undefined : pairKey(pair.test.serialId, pair.agent, pair.repeat);
      if (serialUnitKey !== undefined && executedSerialUnits.has(serialUnitKey)) continue;
      await this.options.beforePair?.();
      if (this.interruptSignal.aborted) {
        this.emit(unstartedResult(pair, interruptedSkip(this.interruptSignal)));
        continue;
      }
      if (serialUnitKey !== undefined) {
        executedSerialUnits.add(serialUnitKey);
        const members = ordered.filter(
          (member) => member.test.serialId === pair.test.serialId && member.agent === pair.agent && member.repeat === pair.repeat,
        );
        if (realm !== null) await this.realms.leave(realm);
        realm = null;
        const group = await runSerialUnit(this, members, file);
        if (group.status !== 'passed') failed = true;
        continue;
      }
      this.pairStarted(pair);
      realm = await this.runOrdinaryPair(pair, file, realm);
      if (realm === null) failed = true;
      else reusable = realm;
      if (realm !== null) {
        const teardownFailure = await this.realms.leaveFinished(realm, ordered.slice(index + 1));
        if (teardownFailure !== undefined) {
          await this.realms.leave(realm);
          realm = null;
        }
      }
    }
    if (realm !== null) await this.realms.leave(realm);
    if (keepRealm && !failed && reusable !== null && this.runErrors.length === runErrorsBefore) this.realms.keep(reusable);
  }

  recordDisappeared(message: string): void {
    this.runErrors.push({
      error: serializeError(new ConfigurationError('COLLECTION_ERROR', message), {
        phase: 'collection',
      }),
    });
  }

  private async runOrdinaryPair(
    pair: TestTargetPair,
    file: FileRef,
    incomingRealm: Realm | null,
  ): Promise<Realm | null> {
    const attempts: AttemptRecord[] = [];
    let realm = incomingRealm;
    let hookFailure: SerializedError | undefined;

    const finalStatus = await runWithRetries(
      pair.options.retries + 1,
      this.interruptSignal,
      async (attemptIndex) => {
        this.options.events?.onAttemptStart?.(pair, attemptIndex);
        if (realm === null) realm = await this.realms.create(file);
        const registered = findRegistered(realm, pair.test);
        if (registered === undefined) {
          this.recordDisappeared(
            `test ${pair.test.id} disappeared on re-import; registration must be deterministic`,
          );
          return undefined;
        }
        hookFailure = await this.realms.enterScopes(realm, registered);
        if (hookFailure !== undefined) return undefined;
        const attempt = await this.runAttempt(pair, registered, realm, attemptIndex, {
          kind: 'ordinary',
        });
        attempts.push(attempt);
        this.options.events?.onAttempt?.(pair, attempt);
        if (isFailedStatus(attempt.status) || attempt.expectedFailure?.error !== undefined) {
          await this.realms.leave(realm);
          realm = null;
        }
        return attempt;
      },
      () => !this.engine.startupFailed,
    );

    this.emit(unitResult(pair, finalStatus, attempts, hookFailure));
    return realm;
  }

  async runSetupUnit(pair: TestTargetPair, freshRegistration?: ModuleRegistration): Promise<void> {
    await preloadVitestExpectIfNeeded();
    if (this.interruptSignal.aborted) {
      this.emit(unstartedResult(pair, interruptedSkip(this.interruptSignal)));
      return;
    }
    this.pairStarted(pair);
    const file: FileRef = { file: pair.test.file, absolutePath: path.resolve(this.config.projectRoot, pair.test.file) };
    const attempts: AttemptRecord[] = [];
    let hookFailure: SerializedError | undefined;

    const finalStatus = await runWithRetries(
      pair.options.retries + 1,
      this.interruptSignal,
      async (attemptIndex) => {
        this.options.events?.onAttemptStart?.(pair, attemptIndex);
        const realm =
          attemptIndex === 0 && freshRegistration !== undefined
            ? this.realms.adopt(freshRegistration, file)
            : await this.realms.create(file);
        const registered = findRegistered(realm, pair.test);
        if (registered === undefined) {
          this.recordDisappeared(`setup ${pair.test.id} disappeared on re-import`);
          return undefined;
        }
        hookFailure = await this.realms.enterScopes(realm, registered);
        if (hookFailure !== undefined) {
          await this.realms.leave(realm);
          return undefined;
        }
        const staging = new SessionStaging(pair.test.sessions);
        const attempt = await this.runAttempt(pair, registered, realm, attemptIndex, {
          kind: 'setup',
          staging,
        });
        attempts.push(attempt);
        this.options.events?.onAttempt?.(pair, attempt);
        await this.realms.leave(realm);
        if (attempt.status === 'passed') {
          for (const [name, saved] of staging.entries()) {
            await this.options.sessionStore.save(name, saved.identity, saved);
          }
        }
        return attempt;
      },
      () => !this.engine.startupFailed,
    );

    this.emit(unitResult(pair, finalStatus, attempts, hookFailure));
  }

  runAttempt(
    pair: TestTargetPair,
    registered: RegisteredTest,
    realm: Realm,
    attemptIndex: number,
    context: AttemptContext,
  ): Promise<AttemptRecord> {
    return withAiTraceScope(
      {
        test: pair.test.titlePath.join(' › '),
        testId: pair.test.id,
        target: this.target.name,
        agent: pair.agent,
        attempt: attemptIndex,
      },
      async () => {
        try {
          return await inLoadOf(realm.registration, () => insideAttempt(() => this.executeAttempt(pair, registered, realm, attemptIndex, context)));
        } finally {
          this.options.events?.onAttemptEnd?.();
        }
      },
    );
  }

  private async executeAttempt(
    pair: TestTargetPair,
    registered: RegisteredTest,
    realm: Realm,
    attemptIndex: number,
    context: AttemptContext,
  ): Promise<AttemptRecord> {
    const attemptId = uuidv7();
    const recordings = pairRecordings(pair, attemptIndex);
    const { trace, video } = recordings;
    const startedAt = timestamp();
    const startedMs = Date.now();
    const shared = context.kind === 'serial' ? context.shared : undefined;
    const onProgress = this.options.events?.onProgress;
    let openSession: TargetSession | null = null;
    const redact = (text: string): string => redactForSession(openSession ?? undefined, this.config.allSecrets, text);
    const redactCut = (text: string): string => (openSession === null ? processSecrets : sessionLedger(openSession, this.config.allSecrets)).redactCut(text);
    let holds: AttemptHolds | undefined;
    let heldTools: HeldTestTools | undefined;
    const hold = this.options.hold;
    const steps = new StepRecorder(attemptId, {
      ...(hold === undefined
        ? {}
        : {
            hold: {
              ask: (request: StepHoldRequest, signal: AbortSignal) => {
                if (request.kind === 'pause' && this.config.ci) {
                  throw new TestError(
                    'PAUSE_UNAVAILABLE',
                    withHint(
                      "a test can't be paused while CI is set, since there isn't anyone to resume it",
                      'remove the screen.pause() call before you commit',
                    ),
                  );
                }

                return holds?.hold(request, signal) ?? Promise.resolve();
              },
              steps: hold.steps && context.kind !== 'setup' && attemptIndex === 0,
            },
          }),
      maxEventsPerStep: this.config.limits.maxEventsPerStep,
      projectRoot: this.config.projectRoot,
      redact,
      redactCut,
      ...(onProgress === undefined
        ? {}
        : { onProgress: reportProgress(attemptId, attemptIndex, (progress) => onProgress(pair, progress), shared?.attemptId) }),
    });
    const priorSteps =
      shared === undefined
        ? () => steps.completed()
        : () => [...shared.priorSteps, ...steps.completed()];
    const secondaryErrors: SerializedError[] = [];
    const attemptAbort = new AbortController();
    const onInterrupt = () => attemptAbort.abort();
    this.interruptSignal.addEventListener('abort', onInterrupt, { once: true });
    const attemptEnd = new AbortController();
    const attempt: ExecutorAttempt = {
      testId: pair.test.id,
      attemptId,
      titlePath: pair.test.titlePath,
      index: attemptIndex,
      signal: attemptEnd.signal,
      memory: shared?.memory ?? new Map<string, unknown>(),
    };

    const artifacts = createAttemptArtifacts({
      artifactsRoot: this.artifactsRoot,
      segments:
        shared?.artifactSegments ??
        attemptSegments(
          this.rerunDir,
          resultSegment({ id: resultId(pair.test.id, this.target.name, pair.agent, pair.repeat), file: pair.test.file, titlePath: pair.test.titlePath }),
          attemptIndex,
        ),
      attemptId: context.kind === 'serial' ? context.memberId : attemptId,
      currentStepId: () => steps.currentStepId,
      ...(this.config.artifactStore === undefined ? {} : { store: this.config.artifactStore }),
      ledger: () => (openSession === null ? undefined : sessionLedger(openSession, this.config.allSecrets)),
      identity: { runId: this.runId, testId: pair.test.id, attemptId: shared?.attemptId ?? attemptId },
    });

    const filePrefix = shared === undefined ? '' : `${attemptId}-`;
    using guests = new AttemptGuestSessions(steps, artifacts, { keep: video?.keep, trace, filePrefix, cleanupTimeout: this.config.cleanupTimeout });
    this.activeGuests = guests;

    const record: AttemptRecord = {
      id: attemptId,
      index: attemptIndex,
      status: 'passed',
      startedAt,
      durationMs: 0,
      steps: [],
      artifacts: artifacts.records,
      secondaryErrors,
      trace,
      cleanup: 'complete',
    };

    let failure: E2EError | undefined;
    let failurePhase: AttemptPhase | undefined;
    let failureSource: SerializedError['source'];
    let skipped: CaughtRuntimeSkip | undefined;
    let expectedFailure = pair.options.expectedFailure;
    let phase: AttemptPhase = 'launch';
    const enter = (next: AttemptPhase): void => {
      phase = next;
      steps.phase = next === 'beforeEach' || next === 'afterEach' ? next : undefined;
      steps.holdable = next === 'beforeEach' || next === 'body';
    };
    let timedOut = false;
    const bodyPolls = new PollScope('the test body');
    const soft = new SoftFailures(steps);
    let lastVerifiedAtFailure = -1;
    let verifiedAtAppError: number | undefined;
    let implicatesUnconfirmed = false;
    const recordFailure = (cause: unknown, atPhase: AttemptPhase): void => {
      const classified = classifyError(cause);
      const stepSource = steps.sourceOf(cause);
      if (!isModelUnreachable(classified)) implicatesUnconfirmed = true;
      if (failure !== undefined) {
        secondaryErrors.push(
          serializeError(classified, { phase: atPhase, projectRoot: this.config.projectRoot, redact, stepSource }),
        );
        return;
      }
      lastVerifiedAtFailure = verifiedAtAppError ?? steps.lastVerifiedStepIndex;
      failure = classified;
      failurePhase = atPhase;
      failureSource = stepSource;
    };
    let evidenceTried = false;
    const captureEvidence = async (error = failure): Promise<void> => {
      if (error === undefined || evidenceTried || openSession === null || this.interruptSignal.aborted) return;
      if (inMemory !== undefined && error.code === 'UNSUPPORTED_CAPABILITY' && steps.all().length === 0) return;
      evidenceTried = true;
      const evidence = await captureFailureEvidence({
        session: openSession,
        error,
        ownStep: isOwnStep(steps.all().findLast((step) => step.status !== 'passed') ?? {}),
        ledger: sessionLedger(openSession, this.config.allSecrets),
        config: this.config,
        artifacts: artifacts.sink,
        operation: (signal, timeoutMs) => ({ signal, timeoutMs, origin: 'test' }),
        interrupt: this.interruptSignal,
      }).catch(() => undefined);
      if (evidence !== undefined) record.failure = evidence;
    };
    const inMemory = this.options.inMemory?.file === pair.test.file ? this.options.inMemory : undefined;
    let contextRecordings: ContextRecordings | undefined;

    let cutBody: ((cause: unknown) => void) | undefined;
    let endBudget: (() => void) | undefined;
    this.strayFailure = (cause) => {
      if (cutBody !== undefined) {
        attemptAbort.abort();
        cutBody(cause);
        return;
      }
      recordFailure(cause, phase);
    };

    const finishAttempt = async (): Promise<void> => {
      if (skipped !== undefined) record.skip = { cause: skipped.cause, reason: recordedText(skipped.reason, redact, 8192) };
      if (failure === undefined) {
        record.status = skipped === undefined ? 'passed' : 'skipped';
      } else {
        record.status = classifyAttemptStatus(failure, timedOut, this.interruptSignal.aborted);
        record.error = serializeError(failure, { phase: failurePhase ?? phase, projectRoot: this.config.projectRoot, redact, stepSource: failureSource });
        await captureEvidence();
      }
      settleExpectedFailure(record, expectedFailure, {
        serialize: (error) => serializeError(error, { phase: 'body', projectRoot: this.config.projectRoot, redact }),
        redact,
      });
      const missing = context.kind === 'setup' && record.status === 'passed' ? context.staging.missing() : [];
      if (missing.length > 0) {
        record.status = 'failed';
        record.error = serializeError(
          new E2EError('test', 'SESSION_CONTRACT', `setup must save each declared session exactly once; missing: [${missing.join(', ')}]`),
          { phase: 'body' },
        );
      }
      const cleanupFailure = (cause: unknown) => {
        record.cleanup = 'failed';
        secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: this.config.projectRoot, redact }));
      };
      for (const cause of await heldTools?.settleRecordings() ?? []) cleanupFailure(cause);

      if (openSession !== null) {
        if (shared !== undefined) {
          await this.engine.stopRunningRecording(openSession, artifacts.sink, cleanupFailure);
        } else {
          await this.engine.closeSession(openSession, { video: videoDisposition(video, record.status), holdSecrets: guests.holdSecrets }, artifacts.sink, cleanupFailure);
        }
        const environment = openSession.environment.read(redact);
        if (environment !== undefined) record.environment = environment;
      }
      for (const cause of await guests.settle(record.status)) cleanupFailure(cause);
      this.activeGuests = undefined;
      openSession?.appLog.route(undefined, { traceOnly: true });
      openSession?.downloads.route(undefined);
      openSession?.screens.route(undefined);
      steps.appLogs.close();
      if (keepsTrace(record)) {
        try {
          await writeAppLogFile(artifacts.sink, `${filePrefix}default`, steps.appLogs.lines());
        } catch (cause) {
          cleanupFailure(cause);
        }
      }
    };

    try {
      const fixturePlan = planAttemptFixtures(this.target, registered, {
        beforeEach: this.realms.hooksFor(realm, registered, 'beforeEach'),
        afterEach: this.realms.hooksFor(realm, registered, 'afterEach'),
      });
      const session =
        shared?.session ??
        (await this.launchSession({ attemptId, session: pair.options.session, recordings }, artifacts.dir, attemptAbort.signal, record));
      openSession = session;
      requireAppErrors(pair, this.target, session);
      if (inMemory === undefined && this.config.cache.mode !== 'off') {
        contextRecordings = new ContextRecordings({
          cache: this.config.cache,
          projectRoot: this.config.projectRoot,
          projectId: this.config.projectId,
          testId: pair.test.id,
          target: replayIdentity(this.target),
          replay: attemptIndex === 0,
          recordings: this.storedRecordings,
        });
      }
      const cache = contextRecordings?.cache();
      session.appLog.route((event, at) => {
        if (heldTools?.runningCall !== true) {
          steps.recordAppEvent(event, at);
          return;
        }

        if (event.kind === 'log') {
          steps.appLogs.push(event.entry, at);
        }
      });
      routeDownloads(session, artifacts.sink, () => steps.captureAttachment(), () => sessionLedger(session, this.config.allSecrets));
      session.screens.route((observation) => {
        if (heldTools?.runningCall === true) {
          return;
        }

        steps.recordScreen(() =>
          traceScreen(observation, {
            ledger: sessionLedger(session, this.config.allSecrets),
            maxBytes: this.config.limits.maxObservationBytes,
            appOrigin: session.baseUrl?.origin,
          }),
        );
      });

      const announce = (remainingMs?: number): void =>
        this.options.events?.onAttemptDeadline?.(pair, { index: attemptIndex, id: attemptId, startedAt, timeoutMs: timeout.timeoutMs, ...(remainingMs === undefined ? {} : { remainingMs }) });
      const budget = new AttemptBudget(attemptAbort.signal, new Deadline(pair.options.timeout));
      endBudget = () => budget.end();
      const timeout = new AttemptTimeout(budget, pair.options.timeout, steps, announce);
      announce();
      const saveSession =
        context.kind !== 'setup'
          ? undefined
          : async (name: string): Promise<void> => {
              if (session.captureState === undefined) {
                throw new ConfigurationError(
                  'UNSUPPORTED_CAPABILITY',
                  `target "${this.target.name}" has no engine storage capability for session.save()`,
                );
              }
              const signal = budget.signal;
              const state = await session.captureState({ signal, timeoutMs: this.config.actionTimeout, origin: 'test' });
              if (signal.aborted) throw abortError(signal, cancelledError);
              context.staging.stage(
                name,
                state,
                carriedSecrets(sessionLedger(session, this.config.allSecrets), this.config.allSecrets),
                targetIdentity(this.target),
              );
            };
      const onEvent = this.options.onEvent;
      const notice = onEvent === undefined ? undefined : (message: string): void => onEvent({ type: 'notice', message });
      const environment = {
        config: inMemory?.agents === undefined ? this.config : { ...this.config, agents: inMemory.agents },
        target: this.target,
        session,
        steps,
        budget,
        runId: this.runId,
        attemptId,
        attempt,
        artifacts: testArtifacts(this.config, pair, this.writtenScreenshots, artifacts.sink),
        priorSteps,
        agentContext: pair.options.agentContext,
        agent: pair.agent,
        saveSession,
        ...(cache === undefined ? {} : { cache }),
        debug: this.engine.debug,
        models: this.models,
        services: this.services,
      };
      await preloadAgentIfNeeded();
      const engine = this.engine;
      const { fixtures: builtIns, agentRuntime } = createFixtures({
        ...environment,
        launch: createLaunch(environment, {
          config: this.config, headed: this.options.headed, reserveHost: this.options.reserveHost,
          guests,
          onLaunchCleanup: (error) => {
            record.cleanup = 'failed';
            secondaryErrors.push(error);
          },
          sessions: consumedSessions(pair.options),
          restore: (name) => this.options.sessionStore.load(name, targetIdentity(this.target)),
          recordings: contextRecordings,
          engine,
          failOnAppError: failsOnAppError(pair, this.target),
          servicesForTarget: this.options.servicesForTarget,
          ...(notice === undefined ? {} : { notice }),
        }),
      });
      if (hold !== undefined) {
        const loadTools = async (): Promise<HeldTestTools> => {
          const { HeldTestTools } = await import('./worker/held-test-tools.ts');
          return heldTools ??= new HeldTestTools({
            output: this.config.output,
            runtime: { ...agentRuntime, artifacts: artifacts.sink },
            runId: this.runId,
            target: this.target,
            headed: this.options.headed,
            runRecordsVideo: video !== undefined,
            notice,
            services: this.services,
          });
        };
        if (hold.steps) await loadTools();
        const screens = {
          ledger: sessionLedger(session, this.config.allSecrets),
          maxBytes: this.config.limits.maxObservationBytes,
          appOrigin: session.baseUrl?.origin,
        };

        holds = holdAttemptSteps({
          timeout,
          signal: attemptAbort.signal,
          attempt: {
            target: this.target.name,
            testId: pair.test.id,
            agent: pair.agent,
            repeat: pair.repeat,
            title: pair.test.titlePath.join(' › '),
          },
          ask: async (step, signal, readScreen) => hold.ask(
            step,
            signal,
            {
              readScreen,
              readLogs: async () => {
                const { numberedAppLogLines } = await import('../report/failure-text.ts');
                return numberedAppLogLines(steps.all(), steps.appLog(), 'text').map(({ line }) => line);
              },
            },
            heldTools ?? await loadTools(),
          ),
          readScreen: (signal: AbortSignal) => readHeldScreen(session, { signal, timeoutMs: this.config.actionTimeout, origin: 'test' }, screens),
        });
      }
      publishAttempt(
        {
          attemptId,
          step: attemptStep(steps, budget),
          testKind: pair.test.kind,
          assertionTimeout: this.config.assertionTimeout,
          toPass: this.config.toPass,
          pollIntervals: this.config.pollIntervals,
          recordSecondaryError: (error) => {
            secondaryErrors.push(serializeError(error, { phase, projectRoot: this.config.projectRoot, redact, stepSource: steps.sourceOf(error) }));
          },
          budget,
          soft,
          ...(context.kind === 'ordinary'
            ? {
                expectFailure: (reason: string) => {
                  if (phase === 'afterEach') throw lateExpectedFailureError();
                  expectedFailure ??= reason;
                },
              }
            : {}),
          setTimeout: (update) => {
            if (phase !== 'beforeEach' && phase !== 'body') return 'teardown';
            return timeout.set(update(timeout.timeoutMs)) ? 'set' : 'ended';
          },
        },
        attemptEnd.signal,
      );

      const fixtures = fixturePlan.open({ builtIns, pool: this.workerFixtures, signal: attemptAbort.signal });

      const abandonNotAwaited = async (): Promise<E2EError[]> => {
        if (attemptEnd.signal.aborted) return [];
        const pollsNotAwaited = bodyPolls.close();
        const guestsAbandoned = guests.abandonRunning();
        const stepsNotAwaited = steps.abandonRunning();
        steps.holdable = false;
        if (stepsNotAwaited !== undefined) {
          attemptAbort.abort();
          await withTimeout(
            steps.settleAbandoned(),
            this.config.cleanupTimeout,
            () => new Error('abandoned steps did not settle'),
          ).catch(() => undefined);
        }
        return [stepsNotAwaited, ...(await guestsAbandoned), pollsNotAwaited].filter((error) => error !== undefined);
      };
      const mainWork = async (): Promise<void> => {
        try {
          await fixtures.run((next, owner) => {
            timeout.checkSetup();
            enter(next);
            steps.owner = owner;
          }, attemptAbort.signal);
        } catch (cause) {
          const notAwaited = await abandonNotAwaited();
          if (isRuntimeSkip(cause)) throw cause;
          for (const secondary of [...notAwaited, soft.close(redact)]) {
            if (secondary !== undefined) {
              secondaryErrors.push(serializeError(secondary, { phase: 'body', projectRoot: this.config.projectRoot, redact }));
            }
          }
          throw cause;
        }
        const [notAwaited, ...moreNotAwaited] = await abandonNotAwaited();
        for (const secondary of moreNotAwaited) {
          secondaryErrors.push(serializeError(secondary, { phase: 'body', projectRoot: this.config.projectRoot, redact }));
        }
        if (notAwaited !== undefined) throw notAwaited;
        const softFailure = soft.close(redact);
        if (softFailure !== undefined) throw softFailure;
      };

      const work = this.options.isolated
        ? withAbort(
            runInPollScope(bodyPolls, mainWork),
            this.interruptSignal,
            () => new E2EError('interrupted', 'INTERRUPTED', interruptedInPhase(this.interruptSignal, phase)),
          )
        : runInPollScope(bodyPolls, mainWork);
      const body = Promise.race([
        work,
        new Promise<never>((_, reject) => {
          cutBody = reject;
        }),
      ]);
      try {
        const onTimeout = (): Error => {
          timedOut = true;
          attemptAbort.abort();
          return new TestTimeoutError(`test timed out after ${timeout.timeoutMs} ms in phase ${phase}`);
        };
        const bodyWork = this.engine.debug.time('test.body', () => timeout.race(body, onTimeout));

        await bodyWork.finally(() => {
          void heldTools?.end(new ConfigurationError(
            'NO_SESSION',
            this.interruptSignal.aborted ? 'the run was interrupted' : 'the test attempt ended',
          ));
        });
      } catch (cause) {
        cutBody = undefined;
        bodyPolls.close();
        if (isRuntimeSkip(cause)) {skipped = cause;}
        else {
          recordFailure(cause, phase);
          await captureEvidence();
        }
      }
      cutBody = undefined;
      await guests.quiesce();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const lateSoft = soft.close(redact);
      if (lateSoft !== undefined) {
        recordFailure(lateSoft, 'body');
        await captureEvidence();
      }
      for (const cause of await guests.settlePhase(this.engine.settleAttempt(session))) {
        recordFailure(cause, 'body');
        await captureEvidence();
      }
      if (failure === undefined && skipped === undefined && failsOnAppError(pair, this.target)) {
        const appErrors = uncaughtAppErrorFailure([steps.appLogs, ...guests.appLogStores()]);
        if (appErrors !== undefined) {
          verifiedAtAppError = steps.lastVerifiedStepIndex;
          implicatesUnconfirmed = true;
          await captureEvidence(appErrors);
        }
      }

      enter('afterEach');
      const teardowns = fixtures.cleanup();
      for (const teardown of teardowns) {
        const hookAbort = budget.enter(this.interruptSignal, this.config.cleanupTimeout);
        try {
          await runHook(teardown.label, teardown.run, new AttemptTimeout(budget, this.config.cleanupTimeout, steps), () =>
            hookAbort.abort(),
          );
        } catch (cause) {
          recordTeardownThrow(cause, skipped !== undefined && failure === undefined, (late) => recordFailure(late, 'afterEach'));
        }
      }
      const settled = this.engine.settleAttempt(session, { refreshFacts: teardowns.length > 0 });
      for (const cause of await guests.settlePhase(settled)) recordFailure(cause, 'afterEach');

      if (failure === undefined && skipped === undefined && !this.interruptSignal.aborted && failsOnAppError(pair, this.target)) {
        await guests.closeAll();
        const appErrors = uncaughtAppErrorFailure([steps.appLogs, ...guests.appLogStores()]);
        if (appErrors !== undefined) {
          recordFailure(appErrors, verifiedAtAppError === undefined ? 'afterEach' : 'body');
        }
      }
    } catch (cause) {
      recordFailure(cause, phase);
    } finally {
      bodyPolls.close();
      this.strayFailure = undefined;
      this.lastAttemptTestId = pair.test.id;
      attemptEnd.abort();
      endBudget?.();
      this.interruptSignal.removeEventListener('abort', onInterrupt);
      await finishAttempt();
    }

    await artifacts.settle();
    record.durationMs = Date.now() - startedMs;
    record.steps = [...steps.all()];
    dropDiscardedResponseBodies(record);
    const appLog = steps.appLog();
    if (appLog.length > 0) record.appLog = [...appLog];

    if (contextRecordings) {
      const writes = await contextRecordings.settle({
        status: record.status,
        failed: failure !== undefined,
        lastVerifiedStepIndex: steps.lastVerifiedStepIndex,
        lastVerifiedAtFailure,
        implicatesUnconfirmed,
        survived: soft.survived,
      });
      for (const step of record.steps) {
        const write = writes.get(step.index);
        if (step.cache !== undefined && write !== undefined) step.cache.write = write;
      }
    }
    return record;
  }
}

function dropDiscardedResponseBodies(record: { readonly steps: readonly StepRecord[] } & Parameters<typeof keepsTrace>[0]): void {
  if (keepsTrace(record)) return;
  for (const step of record.steps) {
    for (const event of step.events) {
      if (event.network?.responseBody === undefined) continue;
      const { responseBody: _dropped, ...metadata } = event.network;
      event.network = metadata;
    }
  }
}
