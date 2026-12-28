import { AsyncLocalStorage } from 'node:async_hooks';
import { AgentError, isAgentError } from '../agent/error.ts';
import type { ReplayHandOffReason } from '../agent/executor.ts';
import type { CacheWrite, TraceStep } from '../cache/context.ts';
import type { TraceReplayMissReason } from '../cache/decide.ts';
import { MAX_TRACE_DESCRIPTOR_CHARS, type RecordedModel, type DerivedReason } from '../cache/trace.ts';
import { readRecordedModel } from '../cache/trace-fields.ts';
import { bound } from '../internal/text.ts';
import { obj } from '../internal/objects.ts';
import { markAbandonedRejection, relocateStack } from '../internal/abandoned.ts';
import { withAiTraceStep } from '../internal/ai-trace.ts';
import { asEngineError, classifyError, reportedCause, serializeError, TestError, withHint, type E2EError, type SerializedError } from '../internal/errors.ts';
import { timestamp } from '../internal/ids.ts';
import { abortError, cancelledError, withAbort } from '../internal/time.ts';
import { sourceLocation, type SourceLocation } from '../internal/source.ts';
import type { PhaseTimeout } from './budget.ts';
import type { AppEvent, AppLogEntry, AppLogSource, AppNetworkEvent } from '../engine/surface.ts';
import { APP_LOG_LIMITS, isNetworkErrorOrWarning, NETWORK_LOG_LIMITS, networkUrlLabel } from '../engine/session-routes.ts';
import { MAX_EVENT_DETAIL_CHARS, type STEP_KINDS, type StepEvent, type StepEventNetwork } from './step-event.ts';
import { compareScreens, type ScreenText, type StepScreen } from './step-screens.ts';
import { readSignal } from './operation-scope.ts';
import { processSecrets, redactError } from './secrecy.ts';
import { redactedCopy } from './redact-opening.ts';
import { AppLogStore } from './log-stream.ts';

export { MAX_EVENT_DETAIL_CHARS, type StepEvent, type StepEventNetwork };

export const TEST_STEP_API = 'test.step';

export type StepKind = (typeof STEP_KINDS)[number];

/** Required accounting for every agent step. */
export interface StepMetrics {
  modelCalls: number;
  actionSteps: number;
  observationBytes: number;
  contextBytes: number;
  ledgerBytes: number;
  /** Largest masked image sent to the model in this step, in bytes. */
  pixelBytes?: number;
}

/**
 * Why a vision step fell back to tree-only input. Pixel evidence degrades
 * rather than failing the step.
 */
export type VisionDegradation = 'MASKING_UNPROVEN' | 'UNSUPPORTED_CAPABILITY';

/** Model provenance and usage for one model-backed step. */
export interface StepModelInfo {
  provider: string;
  model: string;
  endpoint: string;
  adapterVersion: string;
  policyVersion: string;
  calls: number;
  tokenAccounting: 'provider' | 'adapter-upper-bound';
  peakTokensPerCall: number;
  inputTokens: number;
  outputTokens: number;
  /**
   * Input tokens the provider served from its prompt cache and wrote to it,
   * summed over the step's calls; present only when the provider reports the
   * split. Cached reads are part of `inputTokens`, not in addition to it.
   */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  estimatedCostUsd?: number;
}

/**
 * How the trace cache participated in one agent step. `self-finalized` means
 * the full trace replayed and the step passed with zero model calls;
 * `agent-concluded` means a replayed prefix handed the step to the executor;
 * `missed` means the executor ran the step from the top, or under
 * `cache.strict` that the step failed without reaching the executor
 * (`replayedActions` says how far a replay got).
 */
export interface StepCacheInfo {
  mode: 'self-finalized' | 'agent-concluded' | 'missed';
  /** The miss or hand-off reason token; absent on `self-finalized`. */
  reason?: TraceReplayMissReason | ReplayHandOffReason;
  /**
   * On a `gap` at a typed value: the rule that made the value this run's
   * data rather than the flow's. Absent for a gap at a project tool.
   */
  derived?: DerivedReason;
  /**
   * `param-collision` when a fresh input overlaps another param or the
   * step cannot be replayed with the input bound only to field fills.
   */
  notRecorded?: 'param-collision';
  replayedActions: number;
  totalActions: number;
  /** The full key digest. Its first 16 characters identify the YAML file. */
  entry?: string;
  /**
   * Why the replay missed or handed off, past what the reason token says:
   * the recorded action it stopped at and what went wrong there, or the
   * screen the recording started on against the one the step did.
   */
  detail?: string;
  /** Configured model when the consulted entry was recorded; absent on older entries. */
  recordedBy?: RecordedModel;
}

/** The cache detail as the report keeps it: what `agent.act()` returns, and what became of the recording once the attempt settled. */
export type StepCacheRecord = StepCacheInfo & {
  /** Set when the attempt ends, so a step's own `result.cache` never has it; see `CacheWrite`. */
  write?: CacheWrite;
};

export interface StepAgentDetails {
  metrics?: StepMetrics;
  model?: StepModelInfo;
  cache?: StepCacheInfo;
  observationRevision?: string;
  observationTruncated?: boolean;
  explanation?: string;
  visionInput?: boolean;
  visionDegraded?: VisionDegradation;
  visionOnly?: boolean;
  turns?: StepTurn[];
}

/**
 * One model turn of an agent step, as the report keeps it: the tool calls
 * the model made and what came back, each bounded. Enough to read why the
 * step ended where it did without the full transcript.
 */
export interface StepTurn {
  /** One-based turn number within the step. */
  index: number;
  /** `tap({"target":"n19"})`, one per tool call, arguments clipped. */
  calls: string[];
  /** The tool results of the turn, clipped; a screen diff reads as its first lines. */
  outcome: string;
}

/** A completed operation. Each recorder assigns its own identity, timing origin and attachments. */
export interface StepResult {
  status: 'passed' | 'failed' | 'blocked' | 'timed-out' | 'cancelled';
  durationMs: number;
  observationRevision?: string;
  /** True when at least one semantic observation in the step was truncated. */
  observationTruncated?: boolean;
  explanation?: string;
  visionInput?: boolean;
  visionDegraded?: VisionDegradation;
  visionOnly?: boolean;
  viewport?: { width: number; height: number; scale: number };
  metrics?: StepMetrics;
  cache?: StepCacheRecord;
  /** The model turns of an agent step, most recent last, bounded. */
  turns?: StepTurn[];
  model?: StepModelInfo;
  /** The configured agent an agent step ran with, by name. */
  agent?: string;
  error?: SerializedError;
}

export interface StepRecord extends StepResult {
  id: string;
  index: number;
  kind: StepKind;
  api: string;
  label: string;
  /**
   * The context the step ran on, when it is not the test's own: one the test
   * made beside it with `launch()`, by its name. Absent for a step
   * of the test's own session.
   */
  actor?: string;
  /** The index of the `test.step` the step ran inside; absent for a step outside one. */
  parent?: number;
  /** The test line the step was called from; absent when no project line was on the stack. */
  source?: SourceLocation;
  startedAt: string;
  events: StepEvent[];
  /** The hook the step ran in; absent for a step of the test body. */
  phase?: StepPhase;
  /** How the last screen the step saw differs from the step before's; absent when it saw none. */
  screen?: StepScreen;
  artifacts: string[];
}

export function isOwnStep(step: Pick<StepRecord, 'actor'>): boolean {
  return step.actor === undefined;
}

/** The hooks a step can run in outside the test body. */
export type StepPhase = 'beforeEach' | 'afterEach';

/** The work a running agent step can be waiting on; see `StepProgressFact`. */
export type StepActivity = 'observe' | 'model' | 'action';

export type StepProgressFact =
  | {
      readonly phase: 'start';
      readonly kind: StepKind;
      readonly api: string;
      readonly label: string;
      /** Where the test called the step, as its record has it; absent when the call site is not in the project. */
      readonly source?: SourceLocation;
    }
  | {
      readonly phase: 'end';
      readonly kind: StepKind;
      readonly api: string;
      readonly label: string;
      readonly status: StepRecord['status'];
      readonly verifies?: true;
      readonly durationMs: number;
      readonly modelCalls: number;
      /** How the trace cache took part, as the finished step records it; absent when the cache was not consulted. */
      readonly cache?: Pick<StepCacheInfo, 'mode' | 'reason'>;
      /** The same redacted error the finished step records. */
      readonly error?: SerializedError;
      readonly explanation?: string;
    }
  | { readonly phase: 'event'; readonly api: string; readonly event: StepEvent }
  | { readonly phase: 'activity'; readonly api: string; readonly activity: StepActivity }
  | { readonly phase: 'replay'; readonly api: string; readonly active: boolean };

export interface StepRunOptions {
  readonly verifies?: boolean;
  readonly agent?: string | undefined;
}

function failedStatus(error: { readonly code: string }, cause: unknown): StepRecord['status'] {
  if (error.code === 'CANCELLED') return 'cancelled';
  return isAgentError(cause) && cause.blocked ? 'blocked' : 'failed';
}

function modelFailure(cause: unknown, redact: (text: string) => string): AgentError | undefined {
  if (!isAgentError(cause)) return undefined;
  if (cause.code !== 'MODEL_PROVIDER_FAILED' && cause.code !== 'CONTEXT_OVERFLOW' && cause.code !== 'MODEL_OUTPUT_INVALID') {
    return undefined;
  }
  const error = new AgentError(cause.code, redact(cause.explanation), {
    blocked: cause.blocked,
    ...(cause.screenshot === undefined ? {} : { screenshot: redact(cause.screenshot) }),
  });
  if (typeof cause.stack === 'string') error.stack = redact(cause.stack);
  else delete error.stack;
  return error;
}

export interface StepRecorderOptions {
  readonly maxEventsPerStep?: number;
  readonly onProgress?: (progress: StepProgressFact, record: StepRecord) => void;
  readonly projectRoot?: string;
  readonly redact?: (text: string) => string;
  readonly signal?: AbortSignal;
  readonly redactThrown?: boolean;
  readonly hold?: RecorderHold;
  readonly appLogs?: AppLogStore;
}

type RecorderHold = {
  readonly ask: (request: StepHoldRequest, signal: AbortSignal) => Promise<void>;
  readonly steps: boolean;
};

/** A step or pause about to wait at `StepRecorderOptions.hold`: what the person stepping through the test is shown. */
export interface StepHoldRequest {
  /**
   * The kind of wait. `step` means a step is held before it runs. `pause`
   * means the test has reached `screen.pause()`.
   */
  readonly kind: 'step' | 'pause';
  /** Expected position in the trace, from 1. A pause uses 0. */
  readonly number: number;
  readonly api: string;
  /** Already redacted. */
  readonly label: string;
  readonly source?: SourceLocation;
}

interface HeldCall {
  readonly group: ActiveGroup | undefined;
  readonly kind: StepKind;
  readonly api: string;
  readonly label: string;
  readonly stack: string | undefined;
  readonly options: StepRunOptions;
  readonly cancel: AbortController;
  promise: Promise<unknown>;
}

interface HeldPause {
  readonly api: string;
  readonly owner: string;
  readonly stack: string | undefined;
  readonly cancel: AbortController;
  promise: Promise<void>;
}

const STEP_STACK_FRAMES = 20;

function stepStack(projectRoot: string | undefined): string | undefined {
  if (projectRoot === undefined) return undefined;
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = STEP_STACK_FRAMES;
  try {
    return new Error().stack;
  } finally {
    Error.stackTraceLimit = limit;
  }
}

/**
 * One line the app logged during an attempt, redacted and bounded: where it
 * came from, how bad it was, when, and the index of the step that was running
 * (else the one that started last); absent before the attempt's first step.
 */
export interface AppLogRecord {
  readonly source: AppLogSource;
  readonly level: Exclude<AppLogEntry['level'], 'debug'>;
  readonly text: string;
  readonly at: string;
  readonly step?: number;
}
export const MAX_NETWORK_URL_CHARS = 1_024;
const MAX_NETWORK_META_CHARS = 128;

function sameNetworkFold(a: StepEventNetwork, b: StepEventNetwork): boolean {
  return (
    a.method === b.method &&
    a.url === b.url &&
    a.status === b.status &&
    a.error === b.error &&
    a.resourceType === b.resourceType &&
    a.contentType === b.contentType &&
    a.responseBytes === b.responseBytes &&
    a.responseBody === b.responseBody
  );
}

function lastNetworkEvent(step: StepRecord): StepEvent | undefined {
  const candidate = step.events.at(-1);
  return candidate?.kind === 'network' ? candidate : undefined;
}

const MAX_QUOTED_LABEL_CHARS = 80;
const MIN_NETWORK_LINE_URL_CHARS = 16;

function quoted(label: string): string {
  return `"${label.length > MAX_QUOTED_LABEL_CHARS ? `${label.slice(0, MAX_QUOTED_LABEL_CHARS - 3)}...` : label}"`;
}

function callName(step: { readonly api: string; readonly label: string }): string {
  return step.label === '' ? step.api : `${step.api} ${quoted(step.label)}`;
}

export interface StepGroupOptions {
  readonly passesThrough?: (thrown: unknown) => boolean;
  readonly signal?: AbortSignal;
}

class FailedSources {
  private readonly objects = new WeakMap<object, SourceLocation>();
  private readonly primitives = new Map<unknown, SourceLocation>();

  set(thrown: unknown, source: SourceLocation): void {
    if (isWeakKey(thrown)) this.objects.set(thrown, source);
    else this.primitives.set(thrown, source);
  }

  get(thrown: unknown): SourceLocation | undefined {
    const own = this.of(thrown);
    if (own !== undefined || !isWeakKey(thrown)) return own;
    const cause = reportedCause(thrown);
    return isWeakKey(cause) ? this.objects.get(cause) : undefined;
  }

  private of(thrown: unknown): SourceLocation | undefined {
    return isWeakKey(thrown) ? this.objects.get(thrown) : this.primitives.get(thrown);
  }
}

function isWeakKey(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

interface ActiveStep {
  readonly record: StepRecord;
  readonly verifies?: true;
  completion?: TraceStep;
  readonly group: ActiveGroup | undefined;
  readonly owner: string;
  readonly stack?: string;
  pending?: Promise<unknown>;
  abandoned?: true;
  named?: { readonly reason: Error; readonly error: Error };
  seenScreen?: () => ScreenText | undefined;
  failedInside?: FailedSources;
}

interface ActiveGroup extends ActiveStep {
  readonly rethrown: Set<unknown>;
  readonly inside: Set<Promise<unknown>>;
}

interface StepScope {
  readonly record?: StepRecord;
  readonly group?: ActiveGroup;
}

const scopes = new AsyncLocalStorage<ReadonlyMap<symbol, StepScope>>();

export class StepRecorder {
  private readonly steps: StepRecord[] = [];
  private readonly scopeKey = Symbol('StepRecorder');
  phase: StepPhase | undefined = undefined;
  owner = 'the test body';
  holdable = false;
  private phaseTimeout: PhaseTimeout | undefined;
  private readonly held = new Set<HeldCall>();
  private readonly pauses = new Set<HeldPause>();
  private readonly active = new Map<string, ActiveStep>();
  private readonly abandonedPromises: Promise<unknown>[] = [];
  // oxlint-disable-next-line no-unused-private-class-members -- read and written through `this.report`, another StepRecorder
  private lastVerified = -1;
  // oxlint-disable-next-line no-unused-private-class-members -- read and written through `this.report`, another StepRecorder
  private completedAgents = 0;
  private readonly logged: AppLogRecord[] = [];
  private readonly traceOnlyLogs = new WeakSet<AppLogRecord>();
  readonly appLogs: AppLogStore;
  private readonly loggedCounts = { errorsAndWarnings: 0, info: 0 };
  private lastScreen: { readonly step: number; readonly screen: ScreenText } | undefined;
  private readonly earlyNavigations: { line: string; at: string }[] = [];
  private readonly earlyNetwork: { network: AppNetworkEvent; at: string }[] = [];
  // oxlint-disable-next-line no-unused-private-class-members -- read and written through `this.report`, another StepRecorder
  private readonly networkCounts = { errors: 0, info: 0 };
  // oxlint-disable-next-line no-unused-private-class-members -- read and written through `this.report`, another StepRecorder
  private networkBodyChars = 0;
  private readonly maxEventsPerStep: number;
  private readonly onProgress: StepRecorderOptions['onProgress'];
  readonly projectRoot: string | undefined;
  private readonly redact: ((text: string) => string) | undefined;
  private readonly signal: AbortSignal | undefined;
  private readonly redactThrown: boolean;
  private retainSteps: number | undefined;
  // oxlint-disable-next-line no-unused-private-class-members -- read and written through `this.report`, another StepRecorder
  private opened = 0;
  private readonly hold: RecorderHold | undefined;
  private readonly report: StepRecorder;
  private readonly actor: string | undefined;
  private cut = false;
  private readonly failed = new FailedSources();

  constructor(
    private readonly idPrefix: string,
    options: StepRecorderOptions = {},
    context?: { readonly report: StepRecorder; readonly actor: string },
  ) {
    this.report = context?.report ?? this;
    this.actor = context?.actor;
    this.maxEventsPerStep = options.maxEventsPerStep ?? 1_000;
    this.onProgress = options.onProgress;
    this.projectRoot = options.projectRoot;
    this.redact = options.redact;
    this.signal = options.signal;
    this.redactThrown = options.redactThrown === true;
    this.hold = options.hold;
    this.appLogs = options.appLogs ?? new AppLogStore((text) => this.redactText(text));
  }

  timedBy(timeout: PhaseTimeout): () => void {
    this.phaseTimeout = timeout;
    return () => {
      if (this.phaseTimeout === timeout) this.phaseTimeout = undefined;
    };
  }

  forContext(actor: string, options: Pick<StepRecorderOptions, 'redact' | 'signal'>): StepRecorder {
    const { redact } = options;
    return new StepRecorder(
      this.idPrefix,
      {
        maxEventsPerStep: this.maxEventsPerStep,
        redact: (text) => this.redactText(redact?.(text) ?? text),
        ...(this.onProgress === undefined ? {} : { onProgress: this.onProgress }),
        ...(this.projectRoot === undefined ? {} : { projectRoot: this.projectRoot }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      { report: this, actor },
    );
  }

  cutOff(): void {
    this.cut = true;
    this.appLogs.close();
    for (const step of this.active.values()) {
      if (step.abandoned) continue;
      step.abandoned = true;
      step.pending?.catch(() => undefined);
      step.record.status = 'cancelled';
      this.finalizeAgentRecord(step.record, `${step.record.api} cancelled`);
      step.record.durationMs = Math.max(0, Date.now() - Date.parse(step.record.startedAt));
      this.publishEnd(step.record, step.verifies);
    }
  }

  sourceOf(thrown: unknown): SourceLocation | undefined {
    return this.failed.get(thrown);
  }

  redactText(text: string): string {
    return this.redact?.(text) ?? text;
  }

  async unrecorded<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (cause) {
      if (!this.redactThrown) throw cause;
      throw redactedCopy(cause, this.redact ?? redactError);
    }
  }

  get busy(): boolean {
    return this.active.size > 0;
  }

  get currentStepId(): string | undefined {
    return this.current()?.id;
  }

  trackCompletion(): Readonly<TraceStep> | undefined {
    const step = this.currentStep();
    if (step === undefined) return undefined;
    step.completion ??= {
      index: step.record.index,
      firstCheck: Infinity,
      completionOrder: Infinity,
      reportWriteFailure: (detail) => {
        const cache = step.record.cache;
        if (cache !== undefined) {
          const message = this.redactText(detail);
          cache.detail = bound(cache.detail === undefined ? message : `${message.replace(/\.$/u, '')}. ${cache.detail}`, 600);
        }
      },
    };
    return step.completion;
  }

  get completedAgentSteps(): number {
    return this.report.completedAgents;
  }

  get lastVerifiedStepIndex(): number {
    return this.report.lastVerified;
  }

  run<T>(
    kind: StepKind,
    api: string,
    rawLabel: string,
    body: () => Promise<T>,
    options: StepRunOptions = {},
  ): Promise<T> {
    const refused = this.refuseInAbortedRead();
    if (refused !== undefined) return refused;
    if (this.cut) return Promise.reject(new TestError('CANCELLED', `${api} cancelled`));
    const label = this.redact?.(rawLabel) ?? rawLabel;
    const group = this.report.enclosingGroup();
    const stack = stepStack(this.projectRoot);
    if (this.hold?.steps === true && this.holdable && this.current() === undefined && readSignal() === undefined) {
      return this.runHeld(this.hold.ask, { group, kind, api, label, stack, options, cancel: new AbortController(), promise: Promise.resolve() }, body);
    }
    return this.start(kind, api, label, stack, body, options, group);
  }

  group<T>(rawTitle: string, body: () => T | Promise<T>, options: StepGroupOptions = {}): Promise<T> {
    const refused = this.refuseInAbortedRead();
    if (refused !== undefined) return refused;
    const opened = this.open('step', TEST_STEP_API, this.redactText(rawTitle), stepStack(this.projectRoot), {}, this.enclosingGroup());
    const step: ActiveGroup = Object.assign(opened, { rethrown: new Set<unknown>(), inside: new Set<Promise<unknown>>() });
    const promise = this.executeGroup(step, body, options);
    step.pending = promise;
    this.runsInside(step.group, promise);
    return promise;
  }

  private refuseInAbortedRead(): Promise<never> | undefined {
    const reading = readSignal();
    if (reading?.aborted === true) {
      const error = abortError(reading, cancelledError);
      markAbandonedRejection(error);
      return Promise.reject(error);
    }
    return undefined;
  }

  private async executeGroup<T>(step: ActiveGroup, body: () => T | Promise<T>, options: StepGroupOptions): Promise<T> {
    const { record } = step;
    const startedMs = Date.now();
    const reading = readSignal();
    const cut = this.cutAfterCallsInside(step, this.cutSignal(reading, options.signal));
    try {
      const work = this.inside({ group: step }, async () => body());
      return await (cut === undefined ? work : withAbort(work, cut.signal, () => cut.signal.reason as Error));
    } catch (thrown) {
      if (step.abandoned || reading?.aborted === true) markAbandonedRejection(thrown);
      if (step.abandoned) throw thrown;
      if (options.passesThrough?.(thrown) !== true) {
        const error = classifyError(thrown);
        record.status = failedStatus(error, thrown);
        if (!step.rethrown.has(thrown)) {
          this.recordError(step, error, thrown, thrown);
        } else if (record.status !== 'cancelled') {
          const inner = step.failedInside?.get(thrown);
          if (inner !== undefined) this.carry(step, thrown, inner);
        }
      }
      step.group?.rethrown.add(thrown);
      throw thrown;
    } finally {
      cut?.release();
      this.active.delete(record.id);
      if (!step.abandoned) {
        record.durationMs = Date.now() - startedMs;
        this.publishEnd(record);
      }
    }
  }

  private cutAfterCallsInside(group: ActiveGroup, signal: AbortSignal | undefined): { readonly signal: AbortSignal; release(): void } | undefined {
    if (signal === undefined) return undefined;
    const after = new AbortController();
    const drain = async (): Promise<void> => {
      const cancelled = new TestError('CANCELLED', `${group.record.api} cancelled`);
      if (group.inside.size > 0) group.rethrown.add(cancelled);
      while (group.inside.size > 0) await Promise.allSettled(group.inside);
      after.abort(cancelled);
    };
    const cut = (): void => void drain();
    if (signal.aborted) cut();
    else signal.addEventListener('abort', cut, { once: true });
    return { signal: after.signal, release: () => signal.removeEventListener('abort', cut) };
  }

  private runsInside(group: ActiveGroup | undefined, call: Promise<unknown>): void {
    if (group === undefined) return;
    group.inside.add(call);
    const ended = (): void => void group.inside.delete(call);
    call.then(ended, ended);
  }

  async pause(): Promise<void> {
    if (this.hold === undefined) {
      return;
    }

    const request: StepHoldRequest = { kind: 'pause', number: 0, api: 'screen.pause', label: '' };
    const stack = stepStack(this.projectRoot);
    const source = sourceLocation(stack, this.projectRoot);
    const pause: HeldPause = { api: request.api, owner: this.owner, stack, cancel: new AbortController(), promise: Promise.resolve() };

    try {
      if (!this.holdable) {
        throw new TestError(
          'INVALID_ARGUMENT',
          withHint(
            `${request.api}() was called after the test body ended (in an afterEach hook, a fixture teardown, or code the test did not await)`,
            'call it in fixture setup, a beforeEach hook, or the test body, and await it',
          ),
        );
      }

      if (this.current() !== undefined || readSignal() !== undefined) {
        throw new TestError(
          'INVALID_ARGUMENT',
          withHint(
            `${request.api}() was called inside another step (an onAction hook or a project tool), an expect.poll read, or a toPass block`,
            'call it between steps in fixture setup, a beforeEach hook, or the test body',
          ),
        );
      }

      this.pauses.add(pause);
      pause.promise = this.hold.ask(source === undefined ? request : { ...request, source }, pause.cancel.signal);
      await pause.promise;
    } catch (cause) {
      if (cause instanceof Error) {
        relocateStack(cause, stack);
      }

      if (pause.cancel.signal.aborted) {
        markAbandonedRejection(cause);
      }

      throw cause;
    } finally {
      this.pauses.delete(pause);
    }
  }

  private runHeld<T>(ask: RecorderHold['ask'], call: HeldCall, body: () => Promise<T>): Promise<T> {
    const source = sourceLocation(call.stack, this.projectRoot);
    this.held.add(call);
    const number = this.steps.length + this.held.size;
    const promise = (async () => {
      try {
        await ask({ kind: 'step', number, api: call.api, label: call.label, ...(source === undefined ? {} : { source }) }, call.cancel.signal);
        call.cancel.signal.throwIfAborted();
      } catch (cause) {
        if (call.cancel.signal.aborted) markAbandonedRejection(cause);
        throw cause;
      } finally {
        this.held.delete(call);
      }
      return this.start(call.kind, call.api, call.label, call.stack, body, call.options, call.group);
    })();
    call.promise = promise;
    return promise;
  }

  private start<T>(
    kind: StepKind,
    api: string,
    label: string,
    stack: string | undefined,
    body: () => Promise<T>,
    options: StepRunOptions,
    group: ActiveGroup | undefined,
  ): Promise<T> {
    const step = this.open(kind, api, label, stack, options, group);
    const promise = this.execute(step, body);
    step.pending = promise;
    this.runsInside(group, promise);
    return promise;
  }

  private file(step: Pick<StepRecord, 'kind' | 'api' | 'label'> & { readonly [Key in 'source' | 'agent' | 'parent']?: StepRecord[Key] | undefined }): StepRecord {
    const index = this.report.opened;
    this.report.opened += 1;
    const record: StepRecord = {
      id: `${this.idPrefix}:${index}`,
      index,
      kind: step.kind,
      api: step.api,
      label: step.label,
      ...(this.actor === undefined ? {} : { actor: this.actor }),
      ...(step.parent === undefined ? {} : { parent: step.parent }),
      ...(step.source === undefined ? {} : { source: step.source }),
      status: 'passed',
      startedAt: timestamp(),
      durationMs: 0,
      events: [],
      ...(step.agent === undefined ? {} : { agent: step.agent }),
      ...(this.report.phase === undefined ? {} : { phase: this.report.phase }),
      artifacts: [],
    };
    this.steps.push(record);
    if (this.report !== this) this.report.steps.push(record);
    return record;
  }

  limitHistory(count = 500): void {
    this.retainSteps = count;
  }

  private open(kind: StepKind, api: string, label: string, stack: string | undefined, options: StepRunOptions, group: ActiveGroup | undefined): ActiveStep {
    const record = this.file({ kind, api, label, source: sourceLocation(stack, this.projectRoot), agent: options.agent, parent: group?.record.index });
    const step: ActiveStep = { record, group, owner: this.owner, ...(options.verifies === true ? { verifies: true } : {}), ...(stack === undefined ? {} : { stack }) };
    this.active.set(record.id, step);
    while (this.retainSteps !== undefined && this.steps.length > this.retainSteps && !this.active.has(this.steps[0]!.id)) this.steps.shift();
    this.publishStart(record);
    for (const { line, at } of this.earlyNavigations.splice(0)) this.fileNavigation(record, line, at);
    for (const { network, at } of this.earlyNetwork.splice(0)) this.fileNetwork(record, network, at);
    return step;
  }

  private cutSignal(reading: AbortSignal | undefined, also?: AbortSignal): AbortSignal | undefined {
    const signals = [reading, this.signal, also].filter((signal) => signal !== undefined);
    return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  }

  private recordError(step: ActiveStep, error: E2EError, caught: unknown, onward: unknown): void {
    const { record } = step;
    const failed = record.status !== 'cancelled';
    record.error = serializeError(error, {
      projectRoot: this.projectRoot,
      redact: this.redact,
      ...(failed ? { stepSource: step.failedInside?.get(caught), callSite: record.source } : {}),
    });
    const { source } = record.error;
    if (!failed || source === undefined) return;
    this.carry(step, onward, source);
    this.report.failed.set(onward, source);
  }

  private carry(step: ActiveStep, thrown: unknown, source: SourceLocation): void {
    for (const around of new Set([step.group, this.currentStep(), this.report.currentStep()])) {
      if (around !== undefined) (around.failedInside ??= new FailedSources()).set(thrown, source);
    }
  }

  private async execute<T>(step: ActiveStep, body: () => Promise<T>): Promise<T> {
    const { record } = step;
    const startedMs = Date.now();
    const reading = readSignal();
    const signal = this.cutSignal(reading);
    try {
      const result = await withAiTraceStep(record, () => {
        const work = this.inside({ record }, body);
        return signal === undefined ? work : withAbort(work, signal, () => new TestError('CANCELLED', `${record.api} cancelled`));
      });
      if (step.abandoned) return result;
      record.durationMs = Date.now() - startedMs;
      if (step.completion !== undefined) {
        step.completion.firstCheck = this.report.opened;
        this.report.completedAgents += 1;
        step.completion.completionOrder = this.report.completedAgents;
      }
      if (step.verifies === true) this.report.lastVerified = Math.max(this.report.lastVerified, record.index);
      return result;
    } catch (thrown) {
      const name = step.named;
      const cause = name !== undefined && thrown === name.reason ? name.error : thrown;
      const failure = modelFailure(cause, this.redact ?? processSecrets.redact);
      if (step.abandoned) {
        const rejection = failure ?? cause;
        markAbandonedRejection(rejection);
        throw rejection;
      }
      record.durationMs = Date.now() - startedMs;
      const failed = classifyError(cause);
      const cut = failed.code !== 'CANCELLED' && this.phaseTimeout?.timeOutIfDue() === true ? cancelledError(failure ?? cause) : undefined;
      const error = cut ?? failed;
      record.status = failedStatus(error, cause);
      const needsRedaction = this.redactThrown && (failure === undefined || cut !== undefined);
      const safeFailure = needsRedaction ? redactedCopy(cut ?? cause, this.redact ?? redactError) : cut ?? failure;
      const onward = safeFailure ?? (asEngineError(cause) !== undefined ? error : cause);
      this.recordError(step, error, cause, onward);
      if (reading?.aborted === true && (error.code === 'CANCELLED' || thrown === reading.reason)) {
        markAbandonedRejection(onward);
      }
      step.group?.rethrown.add(onward);
      throw onward;
    } finally {
      this.active.delete(record.id);
      if (!step.abandoned) {
        this.finalizeAgentRecord(record, record.error?.message ?? `${record.api} ${record.status}`);
        this.settleScreen(record, step.seenScreen);
        this.publishEnd(record, step.verifies);
      }
    }
  }

  abandonRunning(): TestError | undefined {
    const held = [...this.held].map((call) => {
      this.held.delete(call);
      call.cancel.abort();
      const step = this.open(call.kind, call.api, call.label, call.stack, call.options, call.group);
      step.pending = call.promise;
      return step;
    });
    const pauses = [...this.pauses];
    for (const pause of pauses) {
      this.pauses.delete(pause);
      pause.cancel.abort();
      this.abandonedPromises.push(pause.promise);
    }
    const running = [...this.active.values()].filter((step) => step.abandoned === undefined);
    const count = running.length + pauses.length;
    const [pause] = pauses;
    let first: TestError | undefined;
    if (pause !== undefined) {
      const more = count > 1 ? ` and ${count - 1} more` : '';
      first = new TestError(
        'STEP_NOT_AWAITED',
        withHint(`${pause.owner} returned before ${pause.api}()${more} finished`, 'put `await` in front of screen.pause()'),
      );
      relocateStack(first, pause.stack);
    }
    for (const step of running) {
      const { record } = step;
      const more = first === undefined && count > 1 ? ` and ${count - 1} more` : '';
      const error = new TestError(
        'STEP_NOT_AWAITED',
        withHint(
          `${step.owner} returned before ${callName(record)}${more} finished`,
          record.kind === 'step' ? "put `await` in front of test.step(); a fixture can't call use() inside one" : 'put `await` in front of every step call',
        ),
      );
      relocateStack(error, step.stack);
      first ??= error;
      step.abandoned = true;
      record.status = 'failed';
      this.finalizeAgentRecord(record, error.message);
      record.durationMs = Math.max(0, Date.now() - Date.parse(record.startedAt));
      record.error = serializeError(error, { projectRoot: this.projectRoot, redact: this.redact });
      if (step.pending !== undefined) {
        step.pending.catch(() => undefined);
        this.abandonedPromises.push(step.pending);
      }
      this.publishEnd(record, step.verifies);
    }
    for (const { record } of held) this.active.delete(record.id);
    return first;
  }

  nameRunning(reason: Error, error: (call: string) => Error): void {
    for (const step of this.active.values()) {
      const named = error(callName(step.record));
      relocateStack(named, step.stack);
      step.named = { reason, error: named };
    }
  }

  async settleAbandoned(): Promise<void> {
    await Promise.allSettled(this.abandonedPromises);
  }

  private finalizeAgentRecord(record: StepRecord, fallbackExplanation: string): void {
    if (record.kind !== 'agent') return;
    record.metrics = record.metrics === undefined
      ? {
        modelCalls: record.events.filter((item) => item.kind === 'model').length,
        actionSteps: 0,
        observationBytes: record.visionOnly === true
          ? 0
          : record.events.reduce(
            (max, item) => (item.kind === 'observation' && item.bytes !== undefined ? Math.max(max, item.bytes) : max),
            0,
          ),
        contextBytes: 0,
        ledgerBytes: 0,
      }
      : { ...record.metrics };
    if (record.api === 'agent.assert' && record.metrics.modelCalls >= 1) {
      record.observationRevision ??= 'abandoned';
      record.explanation ??= this.redact?.(fallbackExplanation) ?? fallbackExplanation;
    }
  }

  private publishEnd(record: StepRecord, verifies?: true): void {
    this.onProgress?.({
      phase: 'end',
      kind: record.kind,
      api: record.api,
      label: record.label,
      status: record.status,
      ...(verifies === true ? { verifies } : {}),
      durationMs: record.durationMs,
      modelCalls: record.events.filter((event) => event.kind === 'model').length,
      ...(record.cache === undefined ? {} : { cache: { mode: record.cache.mode, ...(record.cache.reason === undefined ? {} : { reason: record.cache.reason }) } }),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(record.explanation === undefined ? {} : { explanation: record.explanation }),
    }, record);
  }

  attachArtifact(artifactId: string): void {
    this.captureAttachment().attach(artifactId);
  }

  captureAttachment(): { readonly stepId: string | undefined; readonly attach: (artifactId: string) => void } {
    const target = this.scope()?.record === undefined ? this.lastOwn() : this.current();
    return {
      stepId: target?.id,
      attach: (artifactId: string): void => {
        if (target !== undefined) target.artifacts.push(artifactId);
      },
    };
  }

  recordEvent(event: StepEvent): void {
    const current = this.current();
    if (current === undefined) return;
    if (event.network !== undefined) {
      const safeUrl = networkUrlLabel(this.redactText(event.network.url)).trim();
      if (safeUrl === '') return;
      const normalized = safeUrl === event.network.url ? event : { ...event, network: { ...event.network, url: safeUrl } };
      this.push(current, normalized);
      return;
    }
    this.push(current, event);
  }

  recordAppEvent(event: AppEvent, at: string = timestamp()): void {
    const target = this.current() ?? this.lastOwn();
    if (event.kind === 'navigation') {
      if (target === undefined) {
        if (this.earlyNavigations.length < this.maxEventsPerStep) this.earlyNavigations.push({ line: event.line, at });
      }
      else {this.fileNavigation(target, event.line, at);}
      return;
    }
    if (event.kind === 'network') {
      const safeUrl = networkUrlLabel(this.redactText(event.network.url)).trim();
      if (safeUrl === '') return;
      const network = safeUrl === event.network.url ? event.network : { ...event.network, url: safeUrl };
      const networkTarget = this.stepForTime(network.startedAt) ?? target;
      if (isNetworkErrorOrWarning(network)) {
        const level = network.error !== undefined || (network.status ?? 0) >= 500 ? 'error' : 'warning';
        this.pushAppLog({ source: 'network', level, text: this.networkLine(network) }, at, networkTarget);
      }
      if (networkTarget === undefined) {
        const earlyCap = NETWORK_LOG_LIMITS.perStep * 2;
        if (this.earlyNetwork.length < earlyCap) {
          this.earlyNetwork.push({ network, at });
        } else if (isNetworkErrorOrWarning(network)) {
          const oldestInfo = this.earlyNetwork.findIndex(({ network: held }) => !isNetworkErrorOrWarning(held));
          if (oldestInfo !== -1) {
            this.earlyNetwork.splice(oldestInfo, 1);
            this.earlyNetwork.push({ network, at });
          }
        }
      } else {
        this.fileNetwork(networkTarget, network, at);
      }
      return;
    }
    this.pushAppLog(event.entry, at, target);
  }

  private pushAppLog(entry: AppLogEntry, at: string, target: StepRecord | undefined): void {
    this.appLogs.push(entry, at);
    if (entry.level === 'debug') return;
    const counted = entry.level === 'info' ? 'info' : 'errorsAndWarnings';
    if (this.loggedCounts[counted] >= APP_LOG_LIMITS[counted]) return;
    this.loggedCounts[counted] += 1;
    const { location } = entry;
    const line = entry.text.replace(/\s+/g, ' ').trim();
    const raw =
      entry.source === 'console' && location !== undefined && location.url !== ''
        ? `${line} (at ${location.url}${location.line === undefined ? '' : `:${location.line}`})`
        : line;
    const redacted = this.redactText(raw);
    const [, request, outcome = ''] = (entry.source === 'network' && /^(\S+ \S+)( .+)?$/.exec(redacted)) || [];
    const text = request === undefined ? bound(redacted, MAX_EVENT_DETAIL_CHARS) : boundNetworkLine(request, outcome);
    const record: AppLogRecord = { source: entry.source, level: entry.level, text, at, ...(target === undefined ? {} : { step: target.index }) };
    if (entry.traceOnly === true) this.traceOnlyLogs.add(record);
    this.logged.push(record);
  }

  appLog(options: { readonly excludeTraceOnly?: boolean } = {}): readonly AppLogRecord[] {
    return options.excludeTraceOnly === true ? this.logged.filter((record) => !this.traceOnlyLogs.has(record)) : this.logged;
  }

  appLogFull(): boolean {
    return this.loggedCounts.errorsAndWarnings >= APP_LOG_LIMITS.errorsAndWarnings;
  }

  recordScreen(read: () => ScreenText | undefined): void {
    const step = this.currentStep();
    if (step !== undefined) step.seenScreen = read;
  }

  private settleScreen(record: StepRecord, read: (() => ScreenText | undefined) | undefined): void {
    if (read === undefined) return;
    let screen: ScreenText | undefined;
    try {
      screen = read();
    } catch {
      return;
    }
    if (screen === undefined) return;
    record.screen = compareScreens(this.lastScreen, screen);
    this.lastScreen = { step: record.index, screen };
  }

  private fileNavigation(target: StepRecord, line: string, at: string): void {
    this.push(target, { kind: 'navigation', startedAt: at, durationMs: 0, status: 'passed', detail: line.replace(/\s+/g, ' ').trim() });
  }

  private redactMethod(raw: string): string {
    const trimmed = raw.replace(/\s+/g, ' ').trim();
    const redacted = this.redactText(trimmed);
    return bound(redacted === trimmed && /^[a-zA-Z]+$/.test(redacted) ? redacted.toUpperCase() : redacted, MAX_NETWORK_META_CHARS);
  }

  private redactNetwork(network: StepEventNetwork): StepEventNetwork {
    const clean = (text: string | undefined, max: number): string | undefined =>
      text === undefined ? undefined : bound(this.redactText(text.replace(/\s+/g, ' ').trim()).trim(), max);
    const allowBody = network.status !== undefined && network.status >= 400;
    const body = allowBody && network.responseBody !== undefined ? bound(this.redactText(network.responseBody).trim(), NETWORK_LOG_LIMITS.errorBodyChars) : undefined;
    return obj({
      method: this.redactMethod(network.method),
      url: clean(network.url, MAX_NETWORK_URL_CHARS) ?? '',
      status: network.status,
      error: clean(network.error, MAX_EVENT_DETAIL_CHARS),
      resourceType: clean(network.resourceType, MAX_NETWORK_META_CHARS),
      contentType: clean(network.contentType, MAX_NETWORK_META_CHARS),
      responseBytes: network.responseBytes,
      responseBody: body === '' ? undefined : body,
    });
  }

  private stepForTime(startedAt: string | undefined): StepRecord | undefined {
    if (startedAt === undefined) return undefined;
    const eventMs = Date.parse(startedAt);
    if (!Number.isFinite(eventMs)) return undefined;
    let fallback: StepRecord | undefined;
    for (let index = this.steps.length - 1; index >= 0; index -= 1) {
      const candidate = this.steps[index]!;
      if (candidate.actor !== this.actor || candidate.kind === 'step') continue;
      const stepMs = Date.parse(candidate.startedAt);
      if (!Number.isFinite(stepMs) || stepMs > eventMs) continue;
      if (this.active.has(candidate.id) || eventMs <= stepMs + candidate.durationMs) {
        return candidate;
      }
      fallback ??= candidate;
    }
    return fallback;
  }

  private networkLine(network: AppNetworkEvent): string {
    const reason = network.statusText !== undefined && network.statusText !== '' ? ` ${network.statusText}` : '';
    const statusPart = network.status === undefined ? undefined : `${network.status}${reason}`;
    const parts = [statusPart, network.error].filter((part) => part !== undefined && part !== '').join(' ');
    const clean = (text: string): string => this.redactText(text.replace(/\s+/g, ' ').trim());
    const outcome = parts === '' ? '' : ` ${clean(parts)}`;
    return boundNetworkLine(`${this.redactMethod(network.method)} ${clean(network.url)}`, outcome);
  }

  private fileNetwork(target: StepRecord, raw: AppNetworkEvent, at: string): void {
    const isError = isNetworkErrorOrWarning(raw);
    const bucket = isError ? 'errors' : 'info';
    const last = lastNetworkEvent(target);

    let stepNetworkCount = 0;
    let oldestInfoIndex = -1;
    for (let index = 0; index < target.events.length; index += 1) {
      const existing = target.events[index]!;
      if (existing.kind !== 'network') continue;
      stepNetworkCount += 1;
      if (oldestInfoIndex === -1 && existing.network !== undefined && !isNetworkErrorOrWarning(existing.network)) {
        oldestInfoIndex = index;
      }
    }
    const mightFold =
      last?.network !== undefined &&
      last.network.status === raw.status &&
      (last.network.error === undefined) === (raw.error === undefined);
    if (!mightFold) {
      if (this.report.networkCounts[bucket] >= NETWORK_LOG_LIMITS[bucket]) return;
      if ((stepNetworkCount >= NETWORK_LOG_LIMITS.perStep || target.events.length >= this.maxEventsPerStep) && (!isError || oldestInfoIndex === -1)) {
        return;
      }
    }

    const redacted = this.redactNetwork(raw);
    const detail = this.networkLine(raw);
    const durationMs = raw.durationMs ?? 0;
    const startedAt = raw.startedAt ?? at;
    const status: StepEvent['status'] = redacted.error !== undefined || (redacted.status ?? 0) >= 500 ? 'failed' : 'passed';

    const foldInto = (existing: StepEvent): void => {
      existing.count = (existing.count ?? 1) + 1;
      existing.durationMs = durationMs;
    };

    if (last?.network !== undefined && last.detail === detail && sameNetworkFold(last.network, redacted)) {
      foldInto(last);
      return;
    }

    let storedNetwork = redacted;
    let bodyCharsCharged = 0;
    if (redacted.responseBody !== undefined) {
      if (this.report.networkBodyChars + redacted.responseBody.length <= NETWORK_LOG_LIMITS.errorBodyBudgetChars) {
        bodyCharsCharged = redacted.responseBody.length;
      } else {
        const { responseBody: _dropped, ...withoutBody } = redacted;
        storedNetwork = withoutBody;
      }
    }
    if (storedNetwork !== redacted && last?.network !== undefined && last.detail === detail && sameNetworkFold(last.network, storedNetwork)) {
      foldInto(last);
      return;
    }

    if (this.report.networkCounts[bucket] >= NETWORK_LOG_LIMITS[bucket]) return;

    if (stepNetworkCount >= NETWORK_LOG_LIMITS.perStep || target.events.length >= this.maxEventsPerStep) {
      if (!isError || oldestInfoIndex === -1) return;
      target.events.splice(oldestInfoIndex, 1);
      this.report.networkCounts.info = Math.max(0, this.report.networkCounts.info - 1);
    }

    this.report.networkBodyChars += bodyCharsCharged;
    this.report.networkCounts[bucket] += 1;
    this.appendEvent(target, { kind: 'network', startedAt, durationMs, status, count: 1, detail, network: storedNetwork });
  }

  private push(step: StepRecord, event: StepEvent): void {
    this.appendEvent(step, {
      ...event,
      ...(event.detail === undefined ? {} : { detail: bound(this.redactText(event.detail), MAX_EVENT_DETAIL_CHARS) }),
      ...(event.network === undefined ? {} : { network: this.redactNetwork(event.network) }),
      ...(event.reasoning === undefined ? {} : { reasoning: this.forReport(event.reasoning) }),
    });
  }

  private appendEvent(step: StepRecord, redacted: StepEvent): void {
    if (step.events.length >= this.maxEventsPerStep) return;
    step.events.push(redacted);
    if (this.onProgress === undefined) return;
    let live = redacted;
    if (redacted.network?.responseBody !== undefined) {
      const { responseBody: _withheld, ...metadata } = redacted.network;
      live = { ...redacted, network: metadata };
    }
    this.onProgress({ phase: 'event', api: step.api, event: live }, step);
  }

  replaying(active: boolean): void {
    const current = this.current();
    if (current === undefined) return;
    this.onProgress?.({ phase: 'replay', api: current.api, active }, current);
  }

  activity(activity: StepActivity): void {
    const current = this.current();
    if (current === undefined) return;
    this.onProgress?.({ phase: 'activity', api: current.api, activity }, current);
  }

  attachAgentDetails(details: StepAgentDetails): void {
    const current = this.current();
    if (current === undefined) return;
    if (details.metrics !== undefined) current.metrics = details.metrics;
    if (details.model !== undefined) current.model = { ...details.model, provider: processSecrets.redact(details.model.provider), model: processSecrets.redact(details.model.model) };
    if (details.cache !== undefined) current.cache = this.cacheForReport(details.cache);
    if (details.observationRevision !== undefined) {
      current.observationRevision = details.observationRevision;
    }
    if (details.observationTruncated !== undefined) {
      current.observationTruncated = details.observationTruncated;
    }
    if (details.explanation !== undefined) {
      current.explanation = this.redact?.(details.explanation) ?? details.explanation;
    }
    if (details.visionInput !== undefined) current.visionInput = details.visionInput;
    if (details.visionDegraded !== undefined) current.visionDegraded = details.visionDegraded;
    if (details.visionOnly !== undefined) current.visionOnly = details.visionOnly;
    if (details.turns !== undefined) {
      current.turns = details.turns.map((turn) => ({ ...turn, calls: turn.calls.map((call) => this.forReport(call)), outcome: this.forReport(turn.outcome) }));
    }
  }

  private forReport(text: string): string {
    return this.report === this ? text : this.report.redactText(text);
  }

  attachViewport(viewport: { width: number; height: number; scale: number }): void {
    const current = this.current();
    if (current !== undefined) current.viewport = viewport;
  }

  all(): readonly StepRecord[] {
    return this.report.steps;
  }

  completed(): readonly StepRecord[] {
    return this.steps.filter((step) => step.actor === this.actor && !this.active.has(step.id));
  }

  private cacheForReport(told: StepCacheRecord): StepCacheRecord {
    const cache = told.detail === undefined ? told : { ...told, detail: this.forReport(told.detail) };
    if (cache.recordedBy === undefined) return cache;
    const { recordedBy, ...rest } = cache;
    const redact = this.redact ?? processSecrets.redact;
    const model = readRecordedModel({ provider: redact(recordedBy.provider), model: redact(recordedBy.model) }, MAX_TRACE_DESCRIPTOR_CHARS);
    return model === undefined ? rest : { ...rest, recordedBy: model };
  }

  private lastOwn(): StepRecord | undefined {
    return this.steps.findLast((step) => step.actor === this.actor && step.kind !== 'step');
  }

  private scope(): StepScope | undefined {
    return scopes.getStore()?.get(this.scopeKey);
  }

  private inside<T>(scope: StepScope, body: () => T): T {
    return scopes.run(new Map(scopes.getStore()).set(this.scopeKey, { ...this.scope(), ...scope }), body);
  }

  private currentStep(): ActiveStep | undefined {
    const record = this.scope()?.record;
    const step = record === undefined ? undefined : this.active.get(record.id);
    return step?.abandoned === undefined ? step : undefined;
  }

  private current(): StepRecord | undefined {
    return this.currentStep()?.record;
  }

  private enclosingGroup(): ActiveGroup | undefined {
    for (let group = this.scope()?.group; group !== undefined; group = group.group) {
      if (this.active.has(group.record.id) && group.abandoned === undefined) return group;
    }
    return undefined;
  }

  private publishStart(record: StepRecord): void {
    const { kind, api, label, source } = record;
    this.onProgress?.({ phase: 'start', kind, api, label, ...(source === undefined ? {} : { source }) }, record);
  }
}

function boundNetworkLine(request: string, outcome: string): string {
  const room = MAX_EVENT_DETAIL_CHARS - outcome.length;
  if (room - request.indexOf(' ') - 1 < MIN_NETWORK_LINE_URL_CHARS) return bound(`${request}${outcome}`, MAX_EVENT_DETAIL_CHARS);
  return `${bound(request, room)}${outcome}`;
}
