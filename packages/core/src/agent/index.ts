import { resolveVision } from '../config/agent.ts';
import { diagnosticCall } from '../engine/surface.ts';
import { TestError, withHint } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { describeIssue, requireStandardSchema } from '../internal/standard-schema.ts';
import { sleep } from '../internal/time.ts';
import type { StepRunOptions } from '../run/steps.ts';
import type { Agent, AgentParams, StandardSchemaV1, VisionMode } from '../types.ts';
import { redactParams, requireInstruction, validateParams } from './act-validation.ts';
import { AgentError, isAgentError, toAgentError } from './error.ts';
import { isUnservedModelError, unservedModelError } from './model/sdk.ts';
import { resolveBoundedBudget, resolveTimeout } from './call-options.ts';
import { judgeAssertion } from './assertion-cache.ts';
import { runActStep, runAssertStep } from './act.ts';
import { judgmentShape, type AgentObservation } from './observation.ts';
import {
  Invocation,
  type AgentContext,
  type InvocationOptions,
} from './invocation.ts';
import type { PromptInput } from './prompts.ts';
import {
  EXPLORE_PLAN,
  EXTRACT_SCHEMA_NAME,
  extractSchema,
  JUDGMENT_SCHEMA,
  LIVE_JUDGMENT_SCHEMA,
  planResponse,
  validateExtractResponse,
  validateJudgmentResponse,
} from './protocol.ts';
import { EXTRACT_REPAIR_OUTLET, EXTRACT_REQUEST, JUDGMENT_REQUEST, PLAN_REQUEST, RECORD_ASSERTION } from './prompts.ts';
import { deriveJsonSchema } from './model/schema.ts';

const EXTRACTION = {
  task: 'extract structured data from the observation',
  request: EXTRACT_REQUEST,
  schemaName: EXTRACT_SCHEMA_NAME,
  validate: validateExtractResponse,
  wrapSchema: extractSchema,
  rejected: (value: unknown) => safeJson({ found: true, value, missing: null }),
  outlet: EXTRACT_REPAIR_OUTLET,
  subject: 'extracted data',
};

const PLANNING = {
  task: 'plan an exploratory test run',
  request: PLAN_REQUEST,
  schemaName: 'explore-plan-1',
  validate: planResponse,
  wrapSchema: undefined,
  rejected: safeJson,
  outlet: undefined,
  subject: 'plan',
};

const DEFAULT_WAIT_INTERVAL_MS = 3_000;

const CHANGE_POLL_MS = 500;
const EXTRACT_MODEL_CALLS = 2;
const ASSERT_MODEL_CALLS = 2;

const VISION_HINT = 'the judge saw the semantic tree only; pass vision: true when the answer is in pixels';
const VISION_HINT_UNPROVEN =
  'the judge saw the semantic tree only; if the engine captures pixels, pass vision: true when the answer is in pixels';

const WAIT_FOR_KEYS = ['params', 'timeout', 'interval', 'maxModelCalls', 'vision', 'agent'] as const;
const EXTRACT_KEYS = ['schema', 'timeout', 'vision', 'agent'] as const;
const ASSERT_KEYS = ['params', 'timeout', 'screenshot', 'vision', 'agent', 'explore', 'maxSteps', 'maxModelCalls'] as const;

export function createAgentFixture(runtime: AgentContext): Agent {

  const visionHint = (): string | undefined => {
    if (runtime.engine.session.artifacts.screenshot === undefined) return undefined;
    const steps = runtime.steps.completed();
    if (steps.some((step) => step.visionDegraded !== undefined)) return undefined;
    return steps.some((step) => step.visionInput === true) ? VISION_HINT : VISION_HINT_UNPROVEN;
  };

  const explain = (judgment: { readonly verdict: string; readonly explanation: string }, vision: VisionMode): string => {
    if (judgment.verdict !== 'inconclusive' || vision !== false) return judgment.explanation;
    const hint = visionHint();
    return hint === undefined ? judgment.explanation : withHint(judgment.explanation, hint);
  };

  const step = async <Value>(
    options: InvocationOptions,
    label: string,
    body: (invocation: Invocation) => Promise<Value>,
    stepOptions: StepRunOptions = {},
  ): Promise<Value> => {
    requireInstruction(label, options.api);
    return runtime.steps.run(
      'agent',
      options.api,
      label,
      async () => {
        const invocation = new Invocation(runtime, { ...options, label });
        try {
          return await body(invocation);
        } catch (cause) {
          const error = unservedModelError(cause) ?? toAgentError(cause);
          if (isUnservedModelError(error)) runtime.reportUnservedModel(error);
          throw error;
        } finally {
          invocation.finish();
        }
      },
      { ...stepOptions, agent: runtime.select(options.agent).name },
    );
  };

  const askJudgment = (invocation: Invocation, instruction: string, observation: AgentObservation, record = false) =>
    invocation.ask({
      schemaName: 'agent-judgment-2',
      schema: record ? JUDGMENT_SCHEMA : LIVE_JUDGMENT_SCHEMA,
      validate: validateJudgmentResponse,
      prompt: { request: record ? RECORD_ASSERTION : JUDGMENT_REQUEST, instruction, observation },
    });

  const judgmentParams = (params: AgentParams | undefined, api: string) => {
    const { projected, templates } = validateParams(params, api, runtime.config);
    return projected === undefined ? { params: undefined, templates } : redactParams(projected, templates, runtime.redact, api);
  };

  const agent: Agent = {
    act: (instruction, options) => runActStep(runtime, instruction, options),
    waitFor(condition, options) {
      rejectUnknownOptions('agent.waitFor', options, WAIT_FOR_KEYS);
      const { params } = judgmentParams(options?.params, 'agent.waitFor');
      const intervalMs = validateInterval(options?.interval);
      const { config } = runtime.select(options?.agent);
      const vision = resolveVision(options?.vision);
      return step(
        {
          api: 'agent.waitFor',
          agent: options?.agent,
          params,
          task: 'judge whether a condition holds',
          timeoutMs: resolveTimeout(options?.timeout, config.judgmentTimeout),
          maxModelCalls: resolveBoundedBudget(options?.maxModelCalls, config.maxModelCalls, 'maxModelCalls'),
          vision,
        },
        condition,
        async (invocation) => {
          let observation = await invocation.observe();
          const screen: ScreenChanges = { changedAt: undefined, observedAt: Date.now() };
          for (let round = 1; ; round += 1) {
            invocation.recordPoll('waitFor', round);
            const judgment = await askJudgment(invocation, condition, observation);
            invocation.note({ explanation: judgment.explanation });
            if (judgment.verdict === 'holds') return;
            observation = await waitForNextJudgment(invocation, {
              since: observation,
              screen,
              intervalMs,
              lastExplanation: explain(judgment, vision),
              signal: runtime.engine.signal,
            });
          }
        },
        { verifies: true },
      );
    },

    extract(instruction, options) {
      rejectUnknownOptions('agent.extract', options, EXTRACT_KEYS);
      requireStandardSchema(options?.schema, 'schema');
      const schema = options.schema;
      const protocol = EXPLORE_PLAN in options ? PLANNING : EXTRACTION;
      const { config } = runtime.select(options.agent);
      const vision = resolveVision(options.vision);
      return step(
        {
          api: 'agent.extract',
          agent: options.agent,
          task: protocol.task,
          timeoutMs: resolveTimeout(options.timeout, config.judgmentTimeout),
          maxModelCalls: EXTRACT_MODEL_CALLS,
          vision,
        },
        instruction,
        async (invocation) => {
          const shape = await deriveJsonSchema(schema);
          const observation = await invocation.observe();
          const responseSchema = shape === undefined || protocol.wrapSchema === undefined ? shape : protocol.wrapSchema(shape);
          let repair: PromptInput['repair'];
          for (;;) {
            const answer = await invocation.ask({
              schemaName: protocol.schemaName,
              schema: responseSchema,
              validate: protocol.validate,
              prompt: {
                request: protocol.request,
                instruction,
                observation,
                ...(repair === undefined ? {} : { repair }),
              },
            });
            if (!answer.found) {
              const missing = answer.missing ?? 'the observation does not show the requested data';
              invocation.note({ explanation: missing });
              throw new AgentError(
                'ASSERTION_INCONCLUSIVE',
                explain({ verdict: 'inconclusive', explanation: `nothing to extract: ${missing}` }, vision),
              );
            }
            const validation = await schema['~standard'].validate(answer.value);
            if (validation.issues === undefined) return validation.value;
            const issue = validation.issues.map(describeIssue).join('; ');
            invocation.recordSchemaRejection(protocol.schemaName);
            if (!invocation.canAsk()) {
              throw new AgentError(
                'MODEL_OUTPUT_INVALID',
                `${protocol.subject} failed schema validation: ${issue}`,
              );
            }
            repair = {
              issue,
              rawText: protocol.rejected(answer.value),
              requiredFields: requiredFields(validation.issues),
              outlet: protocol.outlet,
            };
          }
        },
      );
    },

    assert(assertion, options) {
      rejectUnknownOptions('agent.assert', options, ASSERT_KEYS);
      if (options?.explore !== undefined && typeof options.explore !== 'boolean') {
        throw new TestError('INVALID_ARGUMENT', 'explore must be a boolean');
      }
      if (options?.explore !== true && (options?.maxSteps !== undefined || options?.maxModelCalls !== undefined)) {
        throw new TestError('INVALID_ARGUMENT', 'assert budgets require explore: true');
      }
      const { config, customExecutor } = runtime.select(options?.agent);
      if (customExecutor || options?.explore === true) {
        return runAssertStep(runtime, assertion, options);
      }
      const { params, templates } = judgmentParams(options?.params, 'agent.assert');
      const vision = resolveVision(options?.vision);
      return step(
        {
          api: 'agent.assert',
          agent: options?.agent,
          params,
          task: 'judge whether an assertion holds',
          timeoutMs: resolveTimeout(options?.timeout, config.judgmentTimeout),
          maxModelCalls: ASSERT_MODEL_CALLS,
          vision,
        },
        assertion,
        async (invocation) => {
          const observation = await invocation.observe();
          const judgment = await judgeAssertion(
            runtime, invocation, observation, { instruction: assertion, params, vision, hasUniqueParams: templates.length > 0 },
            (record) => askJudgment(invocation, assertion, observation, record),
          );
          invocation.note({ explanation: judgment.explanation });
          const screenshot = options?.screenshot === false ? undefined : await captureEvidence(invocation);
          if (judgment.verdict === 'holds') return;
          throw new AgentError(
            judgment.verdict === 'fails' ? 'ASSERTION_FAILED' : 'ASSERTION_INCONCLUSIVE',
            explain(judgment, vision),
            screenshot === undefined ? {} : { screenshot },
          );
        },
        { verifies: true },
      );
    },
  };

  async function captureEvidence(invocation: Invocation): Promise<string | undefined> {
    const { screenshot } = invocation.session.artifacts;
    if (screenshot === undefined) return undefined;
    try {
      const relative = await screenshot('assert', diagnosticCall(invocation.operation()));
      runtime.steps.attachArtifact(runtime.artifacts.register('screenshot', relative));
      return relative;
    } catch {
      return undefined;
    }
  }

  return agent;
}

interface ScreenChanges {
  changedAt: number | undefined;
  observedAt: number;
}

async function waitForNextJudgment(
  invocation: Invocation,
  options: {
    readonly since: AgentObservation;
    readonly screen: ScreenChanges;
    readonly intervalMs: number;
    readonly lastExplanation: string;
    readonly signal: AbortSignal;
  },
): Promise<AgentObservation> {
  const { screen } = options;
  const tickMs = Math.min(options.intervalMs, CHANGE_POLL_MS);
  const judgedAt = Date.now();
  const shapeOf = (observation: AgentObservation): string | undefined =>
    judgmentShape(observation, { treeWithheld: invocation.treeWithheld });
  const judgedShape = shapeOf(options.since);
  let shape = judgedShape;
  let judgeAtOnce = false;
  const timedOut = (cause?: unknown): AgentError =>
    new AgentError(
      'STEP_TIMEOUT',
      `waitFor timed out; last judgment: ${options.lastExplanation}`,
      cause === undefined ? {} : { cause },
    );
  for (;;) {
    if (invocation.deadline.expired()) throw timedOut();
    if (!invocation.canAsk()) {
      throw new AgentError(
        'STEP_BUDGET_EXHAUSTED',
        `waitFor exhausted its model-call budget; last judgment: ${options.lastExplanation}`,
      );
    }
    const remainder = Math.min(tickMs, invocation.deadline.remaining());
    if (remainder > 0) await sleep(remainder, options.signal);
    const observation = await invocation.observe().catch((cause: unknown) => {
      if (isAgentError(cause) && cause.code === 'STEP_TIMEOUT') throw timedOut(cause);
      throw cause;
    });
    const next = shapeOf(observation);
    const now = Date.now();
    if (next !== shape) {
      judgeAtOnce = screen.changedAt === undefined || screen.observedAt - screen.changedAt >= options.intervalMs;
      screen.changedAt = now;
      shape = next;
    }
    screen.observedAt = now;
    if (shape === judgedShape) continue;
    if (judgeAtOnce || now - judgedAt >= options.intervalMs) return observation;
  }
}

function validateInterval(intervalMs: number | undefined): number {
  const value = intervalMs ?? DEFAULT_WAIT_INTERVAL_MS;
  if (!Number.isInteger(value) || value < 100 || value > 60_000) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `interval must be an integer from 100 through 60000, got ${String(intervalMs)}`,
    );
  }
  return value;
}

function requiredFields(issues: readonly StandardSchemaV1.Issue[]): readonly string[] {
  const fields = new Set<string>();
  for (const issue of issues) {
    const first = issue.path?.[0];
    if (first === undefined) continue;
    const key = typeof first === 'object' ? first.key : first;
    if (typeof key === 'string') fields.add(key);
  }
  return [...fields];
}

function safeJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}
