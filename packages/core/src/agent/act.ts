import type { ToolExecutionOptions } from 'ai';
import { diagnosticCall } from '../engine/surface.ts';
import { plainToolOutput } from '../cache/tool-call.ts';
import { appLogReaders, createAgentAppLogReader } from './app-log.ts';
import { executorRedactors } from './redaction.ts';
import { executeProjectTool, replayCheck, toolAppliesTo } from './tool.ts';
import type { StepTurn } from '../run/steps.ts';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveTools, resolveVision } from '../config/agent.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import { withAbort, withTimeout } from '../internal/time.ts';
import type { ActionHook, ActOptions, AgentTool, AssertOptions, BeforeActionHook, ActResult, AgentErrorCode, JsonValue, ModelInstance, Secret, VisionMode } from '../types.ts';
import { AgentError, isAgentErrorCode, toAgentError } from './error.ts';
import { redactParams, validateActOptions, validateInstruction, validateParams, validateVerdict } from './act-validation.ts';
import { resolveBoundedBudget, resolveTimeout } from './call-options.ts';
import { RUNTIME_CODES, type StepExecutorContext, type StepVerdict } from './executor.ts';
import { requireLiveModel, type AgentContext, type AgentSelection } from './invocation.ts';
import { projectPriorSteps, serializeLedger } from './ledger.ts';
import { asSdkLanguageModel } from './ai-sdk.ts';
import { isUnservedModelError, unservedModelError } from './model/sdk.ts';
import type { AgentObservation } from './observation.ts';
import type { ObservationFeed } from './observation-feed.ts';
import type { ObservedScreen, ReplayToolCall, ReplayToolResult } from './replay.ts';
import { appLocation } from '../cache/route.ts';
import type { StepAccounting } from './step-accounting.ts';
import { createStepExecution, type StepExecutionBindings } from './step-execution.ts';
import { failedStepOutcome, StepTraceSession, type StepCacheHost, type StepOutcome } from './step-cache.ts';
import { templateParams, type ParamTemplate } from '../cache/template.ts';

const EXPLORATION_MAX_ACTIONS = 10;
const EXPLORATION_MAX_MODEL_CALLS = 6;

interface DispatchSpec {
  readonly api: 'agent.act' | 'agent.assert';
  readonly kind: 'act' | 'assert';
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
  readonly secrets: ReadonlyMap<string, Secret>;
  readonly templates: readonly ParamTemplate[];
  readonly defaultFailureCode: AgentErrorCode;
  readonly timeout: number | undefined;
  readonly maxSteps: number | undefined;
  readonly maxModelCalls: number | undefined;
  readonly screenshot?: boolean;
  readonly vision?: VisionMode;
  readonly tools?: Readonly<Record<string, AgentTool>>;
  readonly onAction?: ActionHook | undefined;
  readonly onBeforeAction?: BeforeActionHook | undefined;
}

export async function runActStep(
  runtime: AgentContext,
  instruction: string,
  options: ActOptions | undefined,
): Promise<ActResult> {
  const normalized = validateInstruction(instruction, 'agent.act');
  validateActOptions(options);
  const { projected, secrets, templates } = validateParams(options?.params, 'agent.act', runtime.config);
  const tools = resolveTools(options?.tools, 'agent.act options', (message) => new TestError('INVALID_ARGUMENT', message));
  const agent = runtime.select(options?.agent);
  const offered = Object.keys(tools).length > 0;
  if (offered && agent.executor.tools !== true) {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `agent.act tools (options.tools) are not supported with the executor ${JSON.stringify(agent.executor.name)}: an executor takes them by declaring tools: true`,
    );
  }
  return dispatchAgentStep(runtime, {
    api: 'agent.act',
    kind: 'act',
    instruction: normalized,
    params: projected,
    secrets,
    templates,
    defaultFailureCode: 'ACTION_FAILED',
    timeout: options?.timeout,
    maxSteps: options?.maxSteps,
    maxModelCalls: options?.maxModelCalls,
    ...(offered ? { tools } : {}),
    onAction: options?.onAction,
    onBeforeAction: options?.onBeforeAction,
  }, agent);
}

export async function runAssertStep(
  runtime: AgentContext,
  assertion: string,
  options: AssertOptions | undefined,
): Promise<void> {
  const normalized = validateInstruction(assertion, 'agent.assert');
  const { projected, templates } = validateParams(options?.params, 'agent.assert', runtime.config);
  const agent = runtime.select(options?.agent);
  const requestedVision = options?.vision;
  const vision = resolveVision(requestedVision);
  if (requestedVision !== undefined && agent.executor.vision !== true) {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `agent.assert vision (options.vision) is not supported with the executor ${JSON.stringify(agent.executor.name)}: the executor decides what its model sees`,
    );
  }
  await dispatchAgentStep(runtime, {
    api: 'agent.assert',
    kind: 'assert',
    instruction: normalized,
    params: projected,
    secrets: new Map(),
    templates,
    defaultFailureCode: 'ASSERTION_FAILED',
    ...assertionLimits(options, agent.config),
    ...(options?.screenshot === undefined ? {} : { screenshot: options.screenshot }),
    ...(vision === false && agent.customExecutor && requestedVision === undefined ? {} : { vision }),
  }, agent);
}

function assertionLimits(options: AssertOptions | undefined, config: AgentSelection['config']): Pick<DispatchSpec, 'timeout' | 'maxSteps' | 'maxModelCalls'> {
  if (options?.explore !== true) return { timeout: options?.timeout, maxSteps: undefined, maxModelCalls: undefined };
  return {
    timeout: options.timeout === undefined ? config.judgmentTimeout : options.timeout,
    maxSteps: options.maxSteps === undefined ? Math.min(EXPLORATION_MAX_ACTIONS, config.maxSteps) : options.maxSteps,
    maxModelCalls: options.maxModelCalls === undefined ? Math.min(EXPLORATION_MAX_MODEL_CALLS, config.maxModelCalls) : options.maxModelCalls,
  };
}

async function dispatchAgentStep(
  runtime: AgentContext,
  raw: DispatchSpec,
  agent: AgentSelection,
): Promise<ActResult> {
  const spec = redactSpec(raw, runtime.redact);
  const context = agent.agentContext === undefined ? undefined : runtime.redact(agent.agentContext);
  return runtime.steps.run('agent', spec.api, spec.instruction, async () => {
    const dispatch = new ActDispatch(runtime, spec, { ...agent, agentContext: context });
    try {
      let verdict: StepVerdict;
      try {
        verdict = await dispatch.run();
      } catch (cause) {
        const error = unservedModelError(cause) ?? toAgentError(cause);
        if (isUnservedModelError(error)) runtime.reportUnservedModel(error);
        throw dispatch.settleThrown(error);
      }
      const evidence = await dispatch.captureEvidence();
      dispatch.settle(validateVerdict(verdict, agent.executor.name, runtime.redact, spec.templates.map(({ value }) => value)), evidence);
      await dispatch.conclude('passed');
      return dispatch.result();
    } catch (cause) {
      await dispatch.conclude(failedStepOutcome(cause));
      throw cause;
    } finally {
      dispatch.finish();
    }
  }, { verifies: spec.kind === 'assert', agent: agent.name });
}

function redactSpec(spec: DispatchSpec, redact: (text: string) => string): DispatchSpec {
  const instruction = redact(spec.instruction);
  if (spec.params === undefined) return { ...spec, instruction };
  return { ...spec, instruction, ...redactParams(spec.params, spec.templates, redact, spec.api) };
}

class ActDispatch {
  private readonly accounting: StepAccounting;
  private readonly feed: ObservationFeed;
  private readonly bindings: StepExecutionBindings;
  private readonly cutToolCalls: () => void;
  private readonly stepCache: StepTraceSession | undefined;
  private readonly stepIndex: number;
  private explanation: string | undefined;
  private verify: StepVerdict['verify'];
  private transcript: string | undefined;
  private turns: StepTurn[] | undefined;
  private sdkModel: ModelInstance | undefined;
  private sdkModelResolved = false;

  constructor(
    private readonly runtime: AgentContext,
    private readonly spec: DispatchSpec,
    private readonly agent: AgentSelection,
  ) {
    const { accounting, feed, bindings, cutToolCalls } = createStepExecution(runtime, {
      accounting: {
        api: spec.api,
        timeoutMs: resolveTimeout(spec.timeout, runtime.config.timeout),
        maxActions: resolveBoundedBudget(spec.maxSteps, agent.config.maxSteps, 'maxSteps'),
        maxModelCalls: resolveBoundedBudget(spec.maxModelCalls, agent.config.maxModelCalls, 'maxModelCalls'),
        contextBytes: new TextEncoder().encode(agent.agentContext ?? '').byteLength,
      },
      observation: {
        pixelsAllowed: spec.vision !== false,
        maxObservationBytes: agent.config.maxObservationBytes,
        maxInputTokens: agent.config.maxInputTokens,
      },
      actions: {
        readOnly: spec.kind === 'assert',
        instruction: spec.instruction,
        params: spec.params,
        secrets: spec.secrets,
        templates: spec.templates,
        trace: () => this.stepCache,
        onAction: spec.onAction,
        onBeforeAction: spec.onBeforeAction,
        replaysTool: (name) => Object.hasOwn(this.stepTools(), name),
      },
    });
    this.accounting = accounting;
    this.feed = feed;
    this.bindings = bindings;
    appLogReaders.set(this.bindings.budgets, createAgentAppLogReader(runtime));
    this.cutToolCalls = cutToolCalls;
    const step = runtime.steps.trackCompletion();
    if (step === undefined) throw new Error('agent step dispatched outside a recorded step');
    this.stepIndex = step.index;
    const cache = spec.kind === 'act' && agent.executor.cache !== 'off' ? runtime.cache : undefined;
    if (spec.kind === 'act' && agent.executor.cache === 'off') {
      runtime.cache?.claimKey('act', spec.instruction, templateParams(spec.params, spec.templates), { name: agent.name, context: agent.agentContext });
    }
    this.stepCache =
      cache === undefined
        ? undefined
        : new StepTraceSession(this.cacheHost(), {
            cache,
            assertionTimeout: runtime.config.assertionTimeout,
            instruction: spec.instruction,
            params: spec.params,
            templates: spec.templates,
            executor: {
              name: agent.executor.name,
              ...(agent.executor.version === undefined ? {} : { version: agent.executor.version }),
            },
            agent: { name: agent.name, context: agent.agentContext },
            redact: runtime.redact,
            maxActions: this.accounting.maxActions,
            step,
          });
  }

  context(): StepExecutorContext {
    // oxlint-disable-next-line typescript/no-this-alias -- the model getter receives the context object as this
    const dispatch = this;
    const ledger = serializeLedger(
      projectPriorSteps(this.runtime.priorSteps()),
      this.runtime.config.limits.maxLedgerBytes,
    );
    this.accounting.metrics.ledgerBytes = ledger.bytes;
    const replayedPrefix = this.stepCache?.replayedPrefix;
    const context: StepExecutorContext = {
      step: {
        kind: this.spec.kind,
        index: this.stepIndex,
        instruction: this.spec.instruction,
        params: this.spec.params,
        ...(this.spec.kind === 'act' && this.spec.templates.length > 0
          ? { inputParams: this.spec.templates.map(({ pointer }) => pointer) }
          : {}),
        secrets: [...this.spec.secrets.values()].map((secret) => ({
          name: secret.name,
          purpose: secret.purpose,
        })),
        ...(this.spec.vision === undefined ? {} : { vision: this.spec.vision }),
        ...(this.spec.tools === undefined ? {} : { tools: this.spec.tools }),
      },
      target: this.runtime.target,
      attempt: { ...this.runtime.attempt, titlePath: this.runtime.attempt.titlePath.map((part) => this.runtime.redact(part)) },
      ...(replayedPrefix === undefined ? {} : { replayedPrefix }),
      signal: this.accounting.signal,
      get model() {
        return dispatch.resolveModel();
      },
      providerOptions: this.agent.config.providerOptions,
      ledger: ledger.text,
      agentContext: this.agent.agentContext,
      ...this.bindings,
      ...(this.stepCache?.recording ? { recordChecks: this.stepCache.recordChecks.bind(this.stepCache) } : {}),
      get verifyOnly() {
        return dispatch.stepCache?.verifyOnly ?? false;
      },
      attachTranscript: (text) => {
        if (this.runtime.debug?.enabled === true && typeof text === 'string' && text !== '') {
          this.transcript = text;
        }
      },
      attachTurns: (turns) => {
        this.turns = turns.map((turn) => ({
          index: turn.index,
          calls: turn.calls.map((call) => this.runtime.redact(call)),
          outcome: this.runtime.redact(turn.outcome),
        }));
      },
    };
    executorRedactors.set(context, this.runtime.redact);
    return context;
  }

  async run(): Promise<StepVerdict> {
    const { accounting } = this;
    const timer = setTimeout(() => {
      accounting.fatalize(
        new AgentError('STEP_TIMEOUT', `${this.spec.api} exceeded its ${accounting.timeoutMs} ms timeout`),
      );
    }, Math.max(1, accounting.remainingMs()));
    try {
      return await Promise.race([
        this.dispatchStep(),
        new Promise<never>((_, reject) => {
          const { signal } = accounting;
          if (signal.aborted) {
            reject(signal.reason as Error);
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async conclude(outcome: StepOutcome): Promise<void> {
    this.cutToolCalls();
    const model = this.agent.config.model;
    await this.stepCache?.conclude(outcome, this.explanation, model === undefined ? undefined : { provider: model.provider, model: model.id }, this.verify);
  }

  async captureEvidence(): Promise<string | undefined> {
    const { screenshot } = this.runtime.engine.session.artifacts;
    if (this.spec.kind !== 'assert' || this.spec.screenshot === false || screenshot === undefined) return undefined;
    const { signal } = this.accounting;
    if (signal.aborted) return undefined;
    try {
      const operation = this.accounting.operation();
      const capture = screenshot('assert', diagnosticCall(operation));
      void capture.catch(() => undefined);
      const relative = await withTimeout(
        withAbort(capture, signal, () => new Error('the step ended before its evidence was captured')),
        operation.timeoutMs,
        () => new Error(`evidence capture outlived its ${operation.timeoutMs} ms operation budget`),
      );
      this.runtime.steps.attachArtifact(this.runtime.artifacts.register('screenshot', relative));
      return relative;
    } catch {
      return undefined;
    }
  }

  settle(verdict: StepVerdict, screenshot?: string): void {
    let settled = verdict;
    const hardStop = this.accounting.hardStop;
    if (hardStop !== undefined) {
      if (hardStop.code === 'CANCELLED') throw hardStop;
      if (settled.status === 'passed') {
        settled = { status: 'blocked', summary: hardStop.message, errorCode: hardStop.code };
      } else if (settled.errorCode === undefined) {
        settled = { ...settled, errorCode: hardStop.code };
      }
    }
    if (
      settled.errorCode !== undefined &&
      RUNTIME_CODES.has(settled.errorCode) &&
      !this.accounting.vouches(settled.errorCode)
    ) {
      throw this.invented(settled.errorCode);
    }
    this.explanation = settled.summary;
    if (settled.status === 'passed') {
      this.verify = settled.verify;
      return;
    }
    const code =
      isAgentErrorCode(settled.errorCode)
        ? settled.errorCode
        : this.spec.defaultFailureCode;
    const assertionCode = this.assertionCode(code);
    throw new AgentError(assertionCode, `${this.spec.api} ${settled.status}: ${settled.summary}`, {
      blocked: settled.status === 'blocked',
      ...(screenshot === undefined ? {} : { screenshot }),
    });
  }

  settleThrown(error: AgentError): AgentError {
    if (!RUNTIME_CODES.has(error.code)) return error;
    const hardStop = this.accounting.hardStop;
    if (hardStop !== undefined) return this.asAssertionError(hardStop);
    if (this.accounting.vouches(error.code)) return this.asAssertionError(error);
    return this.invented(error.code, error);
  }

  private asAssertionError(error: AgentError): AgentError {
    const code = this.assertionCode(error.code);
    return code === error.code ? error : new AgentError(code, error.message, { cause: error });
  }

  private assertionCode(code: AgentErrorCode): AgentErrorCode {
    return this.spec.kind === 'assert' && (code === 'STEP_BUDGET_EXHAUSTED' || code === 'STEP_TIMEOUT' || code === 'STEP_NO_CONCLUSION')
      ? 'ASSERTION_INCONCLUSIVE' : code;
  }

  result(): ActResult {
    const cache = this.stepCache?.cacheInfo;
    return {
      summary: this.explanation ?? '',
      ...(cache === undefined ? {} : { cache }),
      modelCalls: this.accounting.metrics.modelCalls,
      actions: this.accounting.metrics.actionSteps,
    };
  }

  finish(): void {
    this.accounting.close();
    const { metrics } = this.accounting;
    const cacheInfo = this.stepCache?.cacheInfo;
    const latest = this.feed.latest;
    const model = this.accounting.modelInfo(this.agent.executor);
    this.runtime.steps.attachAgentDetails({
      metrics: { ...metrics },
      ...(model === undefined ? {} : { model }),
      ...(cacheInfo === undefined ? {} : { cache: cacheInfo }),
      ...(this.explanation !== undefined ? { explanation: this.explanation } : {}),
      ...(this.spec.vision === 'only' && this.feed.pixelsShown ? { visionOnly: true } : {}),
      ...(latest !== undefined ? { observationRevision: latest.revision } : {}),
      ...(this.turns !== undefined && this.turns.length > 0 ? { turns: this.turns } : {}),
      ...this.feed.reportDetails(),
    });
    this.writeTranscript();
  }

  private async dispatchStep(): Promise<StepVerdict> {
    const replayed = await this.stepCache?.begin();
    if (replayed !== undefined) return replayed;
    if (this.spec.kind === 'act' && this.runtime.cache !== undefined && this.runtime.cache.strict !== false) {
      throw new AgentError(
        'REPLAY_MISSING',
        `executor "${this.agent.executor.name}" declares cache: 'off', so this step has no recording, and cache.strict hands no step to the agent; run this executor without cache.strict, or use one that records`,
      );
    }
    requireLiveModel(this.agent, this.spec.api);
    return this.agent.executor.runStep(this.context());
  }

  private cacheHost(): StepCacheHost {
    const feed = this.feed;
    return {
      get traceEligible() { return feed.traceEligible; },
      latest: () => feed.latest && screenOf(feed.latest, this.runtime.engine.session.baseUrl?.origin),
      observe: async (mode, _target, clock) => screenOf(await this.feed.probe(mode, clock), this.runtime.engine.session.baseUrl?.origin),
      actions: this.bindings.actions,
      callTool: (call: ReplayToolCall) => this.replayTool(call),
      signal: this.accounting.signal,
      remainingMs: () => this.accounting.remainingMs(),
      replaying: (active) => {
        this.runtime.steps.replaying(active);
        this.accounting.replaying(active);
      },
    };
  }

  private stepTools(): Readonly<Record<string, AgentTool>> {
    return { ...this.agent.tools?.(), ...this.spec.tools };
  }

  private async replayTool(call: ReplayToolCall): Promise<ReplayToolResult> {
    const tools = this.stepTools();
    const defined = Object.hasOwn(tools, call.name) ? tools[call.name] : undefined;
    const check = defined === undefined || !toolAppliesTo(defined, this.runtime.target.platform) ? undefined : replayCheck(defined);
    if (defined === undefined || check === undefined) {
      return { status: 'failed', why: `tool "${call.name}" is unavailable or changed` };
    }
    if (!(await check(call.input))) return { status: 'failed', why: 'recorded tool input no longer matches schema' };
    const options: ToolExecutionOptions<unknown> = {
      toolCallId: `replay-${randomUUID()}`,
      messages: [],
      abortSignal: this.accounting.signal,
      context: undefined,
    };
    const output = await this.bindings.budgets.runTool({ name: call.name, mutates: false }, async () =>
      executeProjectTool(defined, structuredClone(call.input), options, this.bindings),
    );
    const json = plainToolOutput(output, this.runtime.redact);
    return json === undefined ? { status: 'gap', why: 'tool output cannot be cached' } : { status: 'ok', output: json };
  }

  private invented(code: AgentErrorCode, cause?: AgentError): AgentError {
    return new AgentError(
      'MODEL_OUTPUT_INVALID',
      `executor "${this.agent.executor.name}" reported runtime code ${code}, which the runtime never assigned`,
      cause === undefined ? {} : { cause },
    );
  }

  private writeTranscript(): void {
    if (this.transcript === undefined) return;
    const stepId = this.runtime.steps.currentStepId ?? 'act';
    const name = `transcript-${stepId.replace(/[^A-Za-z0-9_-]+/g, '-')}.txt`;
    try {
      writeFileSync(join(this.runtime.artifacts.dir, name), this.runtime.redact(this.transcript), 'utf8');
      this.runtime.steps.attachArtifact(this.runtime.artifacts.register('log', name));
    } catch {
    }
  }

  private resolveModel(): ModelInstance | undefined {
    if (!this.sdkModelResolved) {
      const resolved = this.agent.config.model;
      this.sdkModel = resolved === undefined ? undefined : asSdkLanguageModel(resolved.model);
      this.sdkModelResolved = true;
    }
    return this.sdkModel;
  }
}

function screenOf(observation: AgentObservation, appOrigin: string | undefined): ObservedScreen {
  const metadata = {
    viewport: { width: observation.viewport.width, height: observation.viewport.height },
    ...(observation.location === undefined ? {} : { path: appLocation(observation.location, appOrigin) }),
  };
  return observation.kind === 'semantic'
    ? { ...metadata, kind: 'semantic', nodes: observation.nodes }
    : { ...metadata, kind: 'pixels' };
}
