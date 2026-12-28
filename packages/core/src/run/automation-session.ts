import type { ExecutorAttempt } from '../agent/executor.ts';
import type { AgentContext } from '../agent/invocation.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import type { TargetSession } from '../engine/surface.ts';
import { classifyError, ConfigurationError, InfrastructureError, serializeError, TestTimeoutError, type E2EError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { Deadline, MAX_TIMER_MS, withTimeout } from '../internal/time.ts';
import { AttemptBudget } from './budget.ts';
import type { EngineHost, SessionPlan } from './engine-host.ts';
import { createClient, preloadAgentIfNeeded, type ArtifactSink, type Client, type ClientEnvironment } from './client.ts';
import { routeDownloads } from './downloads.ts';
import { redactForSession, sessionLedger } from './secrecy.ts';
import { StepRecorder, type StepRecorderOptions } from './steps.ts';
import { ModelAdapters } from './model-adapters.ts';

interface SessionOutput {
  readonly sink: ArtifactSink;
  settle?(): Promise<void>;
}

export interface SessionOutputOptions {
  readonly id: string;
  readonly steps: StepRecorder;
}

interface SessionOptions {
  readonly overrides?: object | undefined;
  readonly parentBudget?: AttemptBudget;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number | undefined;
  readonly agent?: string | undefined;
  readonly onProgress?: StepRecorderOptions['onProgress'];
  readonly test?: Pick<ExecutorAttempt, 'testId' | 'index' | 'titlePath'>;
  steps?(own: Required<Pick<StepRecorderOptions, 'redact' | 'signal'>>): StepRecorder;
  output(options: SessionOutputOptions): SessionOutput;
  readonly models?: ModelAdapters;
  createCache?(): ClientEnvironment['cache'];
  readonly agentContext?: string | undefined;
  onSessionOpen?(): void;
  readonly cancelsOnClose?: {
    readonly closed: () => E2EError;
    readonly cut: (call: string) => E2EError;
  };
  readonly redactThrown?: boolean;
  readonly state?: SessionPlan['session'];
  readonly video?: SessionPlan['video'] | undefined;
}

export interface AutomationSession {
  readonly runId: string;
  readonly attemptId: string;
  readonly client: Client;
  readonly environment: ClientEnvironment;
  readonly agentRuntime: AgentContext;
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  readonly budget: AttemptBudget;
  readonly artifacts: ArtifactSink;
  readonly signal: AbortSignal;
  readonly redact: (text: string) => string;
  cancel(): void;
  settle(): Promise<void>;
  close(): Promise<readonly SerializedError[]>;
}

export interface SessionHost extends Pick<SessionPlan, 'onEvent' | 'holdSecrets'> {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly runId: string;
  readonly engine: EngineHost;
  readonly services: Readonly<Record<string, unknown>>;
  onLaunchCleanup(error: SerializedError): void;
  readonly signal: AbortSignal;
}

function checkStandaloneOptions(host: Pick<SessionHost, 'signal'>, options: SessionOptions): void {
  if (host.signal.aborted || options.signal.aborted) {
    throw new InfrastructureError('CANCELLED', 'opening the session was cancelled');
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new ConfigurationError('INVALID_CONFIG', 'session timeout must be a positive, finite number of milliseconds');
  }
}

export async function launchSession(
  host: SessionHost,
  options: SessionOptions,
): Promise<AutomationSession> {
  checkStandaloneOptions(host, options);
  const { config, target, engine, runId } = host;
  const attemptId = uuidv7();
  const end = new AbortController();
  const attemptSignal = AbortSignal.any([host.signal, options.signal, end.signal]);
  let session: TargetSession | undefined;
  const redact = (text: string): string => redactForSession(session, config.allSecrets, text);
  const steps = options.steps?.({ redact, signal: attemptSignal }) ?? new StepRecorder(attemptId, {
    maxEventsPerStep: config.limits.maxEventsPerStep, projectRoot: config.projectRoot, redact, signal: attemptSignal,
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.redactThrown === true ? { redactThrown: true } : {}),
  });
  steps.owner = 'the session';
  const ledger = () => session === undefined ? undefined : sessionLedger(session, config.allSecrets);
  const output = options.output({ id: attemptId, steps });
  const artifacts = output.sink;
  const attemptErrors: SerializedError[] = [];
  const recordFailure = (cause: unknown, phase: 'body' | 'cleanup'): void => {
    attemptErrors.push(serializeError(classifyError(cause), { phase, projectRoot: config.projectRoot, redact }));
  };
  const video = options.video;
  const failed = (cause: unknown): never => {
    for (const error of attemptErrors) host.onLaunchCleanup(error);
    throw cause;
  };
  try {
    await preloadAgentIfNeeded();
    session = await engine.launchSession(
      { attemptId, overrides: options.overrides, session: options.state, traced: false, video, onEvent: host.onEvent, holdSecrets: host.holdSecrets }, artifacts.dir, attemptSignal,
      (cause) => recordFailure(cause, 'cleanup'),
    );
  } catch (cause) { return failed(cause); }
  options.onSessionOpen?.();
  const opened = session;
  const closeOpened = () => engine.closeSession(opened, {
    video: video && { policy: video, keep: true },
    holdSecrets: host.holdSecrets,
  }, artifacts, (cause) => recordFailure(cause, 'cleanup'));
  if (attemptSignal.aborted) {
    await closeOpened();
    return failed(new InfrastructureError('CANCELLED', 'opening the session was cancelled'));
  }
  opened.appLog.route((event, at) => steps.recordAppEvent(event, at));
  routeDownloads(opened, artifacts, () => steps.captureAttachment(), ledger);
  const timeoutMs = options.timeoutMs ?? Number.POSITIVE_INFINITY;
  const deadline = new Deadline(timeoutMs);
  const budget = new AttemptBudget(attemptSignal, deadline, options.parentBudget);
  const { testId, titlePath, index } = options.test ?? { testId: `core:${attemptId}`, titlePath: [], index: 0 };
  const attempt: ExecutorAttempt = { testId, attemptId, titlePath, index, signal: end.signal, memory: new Map() };
  let environment: ClientEnvironment;
  let acquired: Client;
  try {
    const cache = options.createCache?.();
    environment = {
      config, target, session: opened, steps, runId, attemptId, attempt, artifacts,
      priorSteps: () => steps.completed(), agent: options.agent, budget, agentContext: options.agentContext,
      models: options.models ?? new ModelAdapters((error) => recordFailure(error, 'body')), debug: engine.debug, services: host.services,
      ...(cache && { cache }),
    };
    acquired = createClient(environment);
  } catch (cause) {
    end.abort();
    await closeOpened();
    return failed(cause);
  }
  let timedOut = false;
  const expire = (): void => {
    if (timedOut) return;
    timedOut = true;
    const timeout = new TestTimeoutError(`session timed out after ${timeoutMs} ms`);
    recordFailure(timeout, 'body');
    end.abort(timeout);
  };
  const remaining = deadline.remaining() + 1;
  const expiry = remaining <= MAX_TIMER_MS ? setTimeout(expire, remaining) : undefined;
  expiry?.unref();
  let cancelled = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(expiry);
    if (deadline.expired()) expire();
    let reason: E2EError | undefined;
    let abandonedStep: E2EError | undefined;
    if (options.cancelsOnClose === undefined) {
      abandonedStep = steps.abandonRunning();
    } else {
      reason = options.cancelsOnClose.closed();
      steps.nameRunning(reason, options.cancelsOnClose.cut);
    }
    end.abort(reason);
    if (abandonedStep !== undefined) recordFailure(abandonedStep, 'body');
  };
  const settle = (): Promise<void> => engine.settleAttempt(opened);
  let ending: Promise<readonly SerializedError[]> | undefined;
  const close = (): Promise<readonly SerializedError[]> => {
    ending ??= (async () => {
      cancel();
      try {
        await withTimeout(steps.settleAbandoned(), config.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', 'abandoned session steps did not settle'));
      } catch (cause) { recordFailure(cause, 'cleanup'); }
      try {
        if (!host.signal.aborted) await settle();
      } catch (cause) { recordFailure(cause, 'body'); }
      try {
        await closeOpened();
      } catch (cause) { recordFailure(cause, 'cleanup'); }
      opened.appLog.route(undefined);
      opened.downloads.route(undefined);
      steps.appLogs.close();
      try { await output.settle?.(); } catch (cause) { recordFailure(cause, 'cleanup'); }
      return attemptErrors;
    })();
    return ending;
  };
  return {
    runId, attemptId, client: acquired, environment, agentRuntime: acquired.agentRuntime,
    session: opened, steps, budget, artifacts, signal: attemptSignal, redact, cancel, settle, close,
  };
}
