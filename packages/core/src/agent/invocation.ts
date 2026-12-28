import type { StepExecutorContext } from './executor.ts';
import type { JSONSchema7 } from 'ai';
import type { AgentCacheContext } from '../cache/context.ts';
import { markUnservedModel } from '../internal/unserved-model.ts';
import { missingModelError, type ResolvedAgentConfig } from '../config/agent.ts';
import type { ResolvedConfig } from '../config/resolve.ts';
import type { TargetSession } from '../engine/surface.ts';
import type { DebugTrace } from '../internal/debug.ts';
import { timestamp } from '../internal/ids.ts';
import { Deadline } from '../internal/time.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import type { SecretResolver } from '../locator/screen.ts';
import type { ArtifactSink } from '../run/client.ts';
import type {
  StepEvent,
  StepMetrics,
  StepModelInfo,
  StepRecord,
  StepRecorder,
  VisionDegradation,
} from '../run/steps.ts';
import type { AgentTool, JsonValue, VisionMode } from '../types.ts';
import { AgentError } from './error.ts';
import { ModelUsage, reasoningField, tokenFields } from './usage.ts';
import type { ExecutorAttempt, StepExecutor } from './executor.ts';
import {
  boundedOperation,
  checkStepClock,
  instrumentPhase,
  recordPolicyEvent,
  retryingObserve,
  type PhaseSpec,
} from './phases.ts';
import {
  tokenUpperBound,
  type ModelAdapter,
  type ModelImage,
} from './model/adapter.ts';
import { observationDetail, pixelsForModel, prepareObservation, type AgentObservation } from './observation.ts';
import { observationByteBudget } from './observation-budget.ts';
import type { ProtocolValidation } from './protocol.ts';
import { maskSchemaDescriptions } from './tool-definitions.ts';
import { POLICY_VERSION, buildPrompt, buildSystem, type PromptInput } from './prompts.ts';

export interface AgentSelection {
  readonly name: string;
  readonly config: ResolvedAgentConfig;
  readonly executor: StepExecutor;
  readonly customExecutor: boolean;
  readonly judge: () => ModelAdapter;
  readonly agentContext: string | undefined;
  readonly tools?: () => Readonly<Record<string, AgentTool>>;
}

export function requireLiveModel(agent: AgentSelection, api: string): void {
  if (agent.customExecutor || agent.config.model !== undefined) return;
  const error = missingModelError(agent.name, `${api} requires a model`);
  throw markUnservedModel(error, error.message);
}

export interface AgentContext {
  readonly engine: LocatorEngine;
  readonly steps: StepRecorder;
  readonly select: (name: string | undefined) => AgentSelection;
  readonly reportUnservedModel: (error: AgentError) => void;
  readonly config: ResolvedConfig;
  readonly target: StepExecutorContext['target'];
  readonly attempt: ExecutorAttempt;
  readonly priorSteps: () => readonly StepRecord[];
  readonly secrets: SecretResolver;
  readonly redact: (text: string) => string;
  readonly redactCut: (text: string) => string;
  readonly artifacts: ArtifactSink;
  readonly cache?: AgentCacheContext;
  readonly debug?: DebugTrace;
  readonly withEngineTools: (project: Readonly<Record<string, AgentTool>>, label: string) => Readonly<Record<string, AgentTool>>;
}

export interface InvocationOptions {
  readonly api: string;
  readonly agent?: string | undefined;
  readonly label?: string;
  readonly params?: Readonly<Record<string, JsonValue>> | undefined;
  readonly task: string;
  readonly timeoutMs: number;
  readonly maxModelCalls: number;
  readonly vision: VisionMode;
}

const MAX_OUTPUT_TOKENS = 8192;

export class Invocation {
  readonly deadline: Deadline;

  private readonly metrics: StepMetrics = {
    modelCalls: 0,
    actionSteps: 0,
    observationBytes: 0,
    contextBytes: 0,
    ledgerBytes: 0,
  };

  private readonly system: string;

  private readonly usage = new ModelUsage();
  private observationRevision: string | undefined;
  private observationTruncated = false;
  private explanation: string | undefined;
  private visionInput = false;
  private visionDegraded: VisionDegradation | undefined;
  private readonly pixelTier: boolean;
  private readonly systemBytes: number;
  private readonly instructionBytes: number;
  readonly agent: AgentSelection;

  constructor(
    private readonly runtime: AgentContext,
    private readonly options: InvocationOptions,
  ) {
    this.agent = runtime.select(options.agent);
    this.deadline = runtime.engine.deadline(options.timeoutMs);
    this.pixelTier = options.vision === true || options.vision === 'only';
    this.system = runtime.redact(buildSystem(options.task, this.agent.agentContext));
    this.systemBytes = tokenUpperBound(this.system);
    this.instructionBytes =
      tokenUpperBound(runtime.redact(options.label ?? '')) +
      (options.params === undefined ? 0 : tokenUpperBound(JSON.stringify(options.params)));
    runtime.steps.attachAgentDetails({ metrics: this.metrics, ...(this.treeWithheld ? { visionOnly: true } : {}) });
  }

  get session(): TargetSession {
    return this.runtime.engine.session;
  }

  private get adapter(): ModelAdapter {
    return this.agent.judge();
  }

  get treeWithheld(): boolean {
    return this.options.vision === 'only';
  }

  private instrument<Value>(
    spec: Omit<PhaseSpec, 'api'>,
    body: () => Promise<Value>,
    detail?: (value: Value) => Partial<StepEvent>,
  ): Promise<Value> {
    return instrumentPhase(this.runtime, { ...spec, api: this.options.api }, body, detail);
  }

  async observe(): Promise<AgentObservation> {
    this.checkDeadline();
    const observation = await this.instrument(
      { kind: 'observation', phase: 'agent.observe' },
      async () => {
        const { fileApp } = this.session;
        if (fileApp && this.options.vision === 'only') {
          throw new AgentError(
            'POLICY_DENIED',
            `${this.options.api} was called with vision: 'only', but no screenshot of an app opened from a file is sent to a model`,
          );
        }
        const pixelsAllowed = this.options.vision !== false && !fileApp;
        const raw = await retryingObserve({
          capture: () => this.session.observe(this.operation(), { automated: true, pixels: this.pixelTier && !fileApp, pixelFallback: pixelsAllowed }),
          guard: (cause) => this.checkDeadline(cause),
          signal: this.runtime.engine.signal,
        });
        const prepared = prepareObservation(raw, {
          redact: this.runtime.redact,
          redactCut: this.runtime.redactCut,
          maxBytes: this.observationByteBudget(),
          pixelsAllowed,
          appOrigin: this.runtime.engine.session.baseUrl?.origin,
        });
        return prepared;
      },
      observationDetail,
    );
    if (!this.treeWithheld) {
      this.metrics.observationBytes = Math.max(this.metrics.observationBytes, observation.bytes);
    }
    this.observationRevision = observation.revision;
    this.runtime.steps.attachAgentDetails({ observationRevision: observation.revision });
    if (observation.kind === 'semantic' && observation.truncated) {
      this.observationTruncated = true;
    }
    if (this.pixelTier || observation.kind === 'pixels') await this.recordPixels(observation);
    return observation;
  }

  private async recordPixels(observation: AgentObservation): Promise<void> {
    const outcome = await pixelsForModel(observation);
    if ('withheld' in outcome) {
      this.loseVision(outcome.withheld);
      return;
    }
    this.visionInput = true;
    this.metrics.pixelBytes = Math.max(this.metrics.pixelBytes ?? 0, outcome.pixels.data.byteLength);
    this.recordPolicy('vision.pixels', 'allowed');
  }

  private loseVision(code: VisionDegradation): void {
    if (this.visionDegraded !== code) {
      this.visionDegraded = code;
      this.recordPolicy('vision.pixels', 'denied', code);
    }
    if (this.options.vision !== 'only') return;
    throw new AgentError(
      'POLICY_DENIED',
      `${this.options.api} was called with vision: 'only', so the screenshot is its only ` +
        `evidence, but pixel evidence is unavailable (${code}); it will not answer from the ` +
        'semantic tree instead',
    );
  }

  private observationByteBudget(): number {
    if (this.treeWithheld) return this.agent.config.maxObservationBytes;
    return observationByteBudget(
      {
        maxObservationBytes: this.agent.config.maxObservationBytes,
        maxInputTokens: this.agent.config.maxInputTokens,
      },
      { fixedBytes: this.systemBytes, instructionBytes: this.instructionBytes, pixels: this.pixelTier },
    );
  }

  async ask<Value>(request: {
    schemaName: string;
    schema: JSONSchema7 | undefined;
    validate: (value: unknown) => ProtocolValidation<Value>;
    prompt: PromptInput;
  }): Promise<Value> {
    requireLiveModel(this.agent, this.options.api);
    let repair: PromptInput['repair'] = request.prompt.repair;
    this.metrics.contextBytes = tokenUpperBound(this.agent.agentContext ?? '');
    for (;;) {
      this.checkDeadline();
      const schema = request.schema === undefined
        ? undefined
        : maskSchemaDescriptions(request.schema, this.runtime.redact, 'the response schema');
      this.consumeModelCall();
      const prompt = this.runtime.redact(
        buildPrompt({
          ...request.prompt,
          ...(this.options.params === undefined ? {} : { params: this.options.params }),
          titlePath: this.runtime.attempt.titlePath,
          ...(this.treeWithheld ? { withholdTree: true } : {}),
          ...(repair === undefined
            ? {}
            : { repair: { ...repair, rawText: repair.rawText === undefined ? undefined : this.runtime.redact(repair.rawText) } }),
        }),
      );
      const images = imagesFor(request.prompt.observation);
      const result = await this.instrument(
        { kind: 'model', phase: 'agent.model', name: request.schemaName },
        () =>
          this.adapter.generate({
            system: this.system,
            prompt,
            ...(images === undefined ? {} : { images }),
            schemaName: request.schemaName,
            schema,
            validate: request.validate,
            maxOutputTokens: MAX_OUTPUT_TOKENS,
            maxInputTokens: this.agent.config.maxInputTokens,
            providerOptions: this.agent.config.providerOptions,
            signal: this.runtime.engine.signal,
            timeoutMs: Math.max(1, this.deadline.remaining()),
          }),
        (generated) => ({
          count: this.usage.record(generated.usage),
          ...tokenFields(generated.usage),
          ...reasoningField(generated.reasoning, this.runtime.redact),
        }),
      );
      if (result.ok) return result.value;
      this.recordSchemaRejection(request.schemaName);
      if (this.canAsk()) {
        repair = {
          issue: result.issue,
          rawText: result.rawText,
        };
        continue;
      }
      this.note({ explanation: result.issue });
      throw new AgentError('MODEL_OUTPUT_INVALID', result.issue);
    }
  }

  recordSchemaRejection(name: string): void {
    this.runtime.steps.recordEvent({
      kind: 'schema',
      startedAt: timestamp(),
      durationMs: 0,
      status: 'failed',
      name,
      code: 'MODEL_OUTPUT_INVALID',
    });
  }

  recordPolicy(name: string, decision: 'allowed' | 'denied', code?: string): void {
    recordPolicyEvent(this.runtime.steps, name, decision, code);
  }

  recordPoll(name: string, round: number): void {
    this.runtime.steps.recordEvent({
      kind: 'poll',
      startedAt: timestamp(),
      durationMs: 0,
      status: 'passed',
      name,
      count: round,
    });
  }

  operation(): ReturnType<LocatorEngine['operation']> {
    return boundedOperation(this.runtime.engine, this.runtime.engine.actionTimeout, this.deadline);
  }

  checkDeadline(cause?: unknown): void {
    checkStepClock({
      signal: this.runtime.engine.signal,
      deadline: this.deadline,
      api: this.options.api,
      timeoutMs: this.options.timeoutMs,
      ...(cause === undefined ? {} : { cause }),
    });
  }

  canAsk(): boolean {
    return this.metrics.modelCalls < this.options.maxModelCalls && !this.deadline.expired();
  }

  note(details: { explanation?: string }): void {
    if (details.explanation !== undefined) this.explanation = details.explanation;
  }

  finish(): void {
    this.runtime.steps.attachAgentDetails({
      metrics: { ...this.metrics },
      ...(this.metrics.modelCalls > 0 ? { model: this.modelInfo() } : {}),
      ...(this.observationRevision !== undefined
        ? { observationRevision: this.observationRevision }
        : {}),
      ...(this.observationTruncated ? { observationTruncated: true } : {}),
      ...(this.explanation !== undefined ? { explanation: this.explanation } : {}),
      ...(this.visionInput ? { visionInput: true } : {}),
      ...(this.treeWithheld ? { visionOnly: true } : {}),
      ...(this.visionDegraded !== undefined ? { visionDegraded: this.visionDegraded } : {}),
    });
  }

  private modelInfo(): StepModelInfo {
    const provenance = this.adapter.provenance;
    return this.usage.report({ ...provenance, policyVersion: POLICY_VERSION }, this.metrics.modelCalls);
  }

  private consumeModelCall(): void {
    if (this.metrics.modelCalls >= this.options.maxModelCalls) {
      throw new AgentError(
        'STEP_BUDGET_EXHAUSTED',
        `${this.options.api} exhausted its model-call budget of ${this.options.maxModelCalls}`,
      );
    }
    this.metrics.modelCalls += 1;
  }
}

function imagesFor(observation: AgentObservation | undefined): readonly ModelImage[] | undefined {
  const pixels = observation?.pixels;
  if (pixels === undefined) return undefined;
  return [
    {
      data: pixels.data,
      mediaType: pixels.mediaType,
      width: pixels.width,
      height: pixels.height,
    },
  ];
}
