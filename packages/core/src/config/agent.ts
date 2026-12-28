import { isPromise } from 'node:util/types';
import { isStepExecutor, type StepExecutor } from '../agent/executor.ts';
import { GRAMMAR_TOOL_NAMES, HARNESS_TOOL_NAMES } from '../agent/action-names.ts';
import { AgentError } from '../agent/error.ts';
import { INSTRUCTION_RESERVE, MIN_OBSERVATION_BYTES } from '../agent/observation-budget.ts';
import { isDefinedTool } from '../agent/tool.ts';
import { boundedInt, timerMs } from './validate.ts';
import { ConfigurationError, errorMessage, TestError } from '../internal/errors.ts';
import { isRecord, obj } from '../internal/objects.ts';
import { didYouMean } from '../internal/suggest.ts';
import type {
  AgentConfig,
  AgentTool,
  AgentToolEntry,
  AgentToolFactory,
  ModelInstance,
  ProviderOptions,
  VisionMode,
} from '../types.ts';

/**
 * Resolved model identity: a caller-supplied AI SDK model instance
 * (`gateway('openai/gpt-6-luna-fast')`, `openrouter(...)`, `openai(...)`, any
 * `LanguageModelV2+`) and the provider and id it reports. The instance owns
 * its own transport and credentials; the runner constructs no model of its
 * own and reads no model variable from the environment. Instances never cross
 * a process boundary: workers re-resolve the config module and construct
 * their own.
 */
export interface ResolvedModel {
  readonly provider: string;
  readonly id: string;
  /**
   * The instance, structurally typed. `asSdkLanguageModel` narrows it at the
   * AI SDK boundary, so this module and the config types built on it name
   * nothing from the optional `ai` peer.
   */
  readonly model: ModelInstance;
}

export function modelLabel(model: Pick<ResolvedModel, 'provider' | 'id'>): string {
  return `${model.provider}/${model.id}`;
}

export interface ResolvedAgentConfig {
  /**
   * The custom brain `agent.act()` dispatches to (`agents.<name>.executor`);
   * undefined selects the built-in agent, built at fixture time from
   * `system` and `tools`. Like model instances, an executor never crosses a
   * process boundary: workers re-resolve the config module.
   */
  readonly executor: StepExecutor | undefined;
  /** The built-in agent needs an explicit model when not replaying from cache. */
  readonly model: ResolvedModel | undefined;
  /**
   * The judgment tier's model: `judge`, or the executor's own judge, when one
   * is configured (both set must agree), else `model`. Undefined only when no
   * model is configured at all, so downstream code has one rule: judgments
   * call `judge`.
   */
  readonly judge: ResolvedModel | undefined;
  /** The built-in agent's guidance, appended to its execution rules; undefined with a custom executor. */
  readonly system: string | undefined;
  /**
   * The built-in agent's project tools, validated; empty with a custom
   * executor. A factory entry is called with the services by
   * `resolveAgentTools`, which every consumer reads the tools through.
   */
  readonly tools: Readonly<Record<string, AgentToolEntry>>;
  readonly maxSteps: number;
  readonly maxModelCalls: number;
  /** Deadline of one judgment-tier call (`assert`, `waitFor`, `extract`), in milliseconds. */
  readonly judgmentTimeout: number;
  readonly maxObservationBytes: number;
  /** Input tokens one model request of this agent may carry; observations are clamped under it. */
  readonly maxInputTokens: number;
  readonly context: string | undefined;
  /** Bytes this agent's `context` may take. */
  readonly maxContextBytes: number;
  /**
   * Provider options sent with every model call, judgments included. This is
   * how a reasoning model's effort is lowered project-wide; an executor that
   * carries its own options keeps them.
   */
  readonly providerOptions: ProviderOptions | undefined;
}

/**
 * The run's resource ceilings, the report's `limits` block: the per-agent
 * ones at the largest any configured agent may use, the rest the runner's
 * fixed internal limits.
 */
export interface ResolvedLimits {
  readonly maxAgentContextBytes: number;
  readonly maxLedgerBytes: number;
  readonly maxObservationBytes: number;
  readonly maxEventsPerStep: number;
  readonly maxModelTokensPerCall: number;
}

const AGENT_KEYS = [
  'model',
  'judge',
  'system',
  'context',
  'tools',
  'executor',
  'maxSteps',
  'maxModelCalls',
  'judgmentTimeout',
  'maxObservationBytes',
  'maxInputTokens',
  'maxContextBytes',
  'providerOptions',
] as const;

const AGENT_KEY_SET: ReadonlySet<string> = new Set(AGENT_KEYS);

const REMOVED_AGENT_KEYS: ReadonlyMap<string, string> = new Map([
  ['timeout', 'use judgmentTimeout, the deadline of one assert, waitFor, or extract call'],
  ['maxTurns', 'use maxModelCalls, the model requests one agent call may make'],
  ['maxModelTokensPerCall', 'use maxInputTokens'],
  ['limits', 'set maxInputTokens and maxContextBytes on the agent; the runner fixes the other limits'],
  ['maxAgentContextBytes', 'use maxContextBytes'],
]);

const BUILT_IN_ONLY_KEYS = ['system', 'tools'] as const;

const AGENT_SHAPE = '{ model, judge, system, context, tools, maxSteps, maxModelCalls, ... }';

const DEFAULT_OBSERVATION_BYTES = 262_144;

const DEFAULT_INPUT_TOKENS = 64_000;

const DEFAULT_CONTEXT_BYTES = 16_384;
const MIN_CONTEXT_BYTES = 1_024;
const MAX_CONTEXT_BYTES = 65_536;
const MAX_LEDGER_BYTES = 8_192;
const MAX_EVENTS_PER_STEP = 1_000;

const DEFAULT_JUDGMENT_TIMEOUT_MS = 30_000;

export const DEFAULT_LIMITS: ResolvedLimits = {
  maxAgentContextBytes: DEFAULT_CONTEXT_BYTES,
  maxLedgerBytes: MAX_LEDGER_BYTES,
  maxObservationBytes: DEFAULT_OBSERVATION_BYTES,
  maxEventsPerStep: MAX_EVENTS_PER_STEP,
  maxModelTokensPerCall: DEFAULT_INPUT_TOKENS,
};

export function runLimits(agents: Iterable<ResolvedAgentConfig>): ResolvedLimits {
  const all = [...agents];
  if (all.length === 0) return DEFAULT_LIMITS;
  return {
    ...DEFAULT_LIMITS,
    maxAgentContextBytes: Math.max(...all.map((agent) => agent.maxContextBytes)),
    maxObservationBytes: Math.max(...all.map((agent) => agent.maxObservationBytes)),
    maxModelTokensPerCall: Math.max(...all.map((agent) => agent.maxInputTokens)),
  };
}

export function resolveAgentConfig(
  value: AgentConfig | undefined,
  label = 'agents.default',
): ResolvedAgentConfig {
  const agent = checkAgentShape(value, label);
  let executor: StepExecutor | undefined;
  if (agent?.executor !== undefined) {
    executor = checkExecutor(agent.executor, `${label}.executor`);
    for (const key of BUILT_IN_ONLY_KEYS) {
      if (agent[key] === undefined) continue;
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${label}.${key} is an option of the built-in agent, and ${label}.executor replaces it: a custom executor brings its own ${key === 'system' ? 'prompt' : 'tools'}; drop ${key} or drop executor`,
      );
    }
  }

  const maxSteps = boundedInt(agent?.maxSteps, `${label}.maxSteps`, 1, 100) ?? 25;
  const maxModelCalls = boundedInt(agent?.maxModelCalls, `${label}.maxModelCalls`, 1, 100) ?? 25;
  const judgmentTimeout =
    timerMs(agent?.judgmentTimeout, `${label}.judgmentTimeout`) ?? DEFAULT_JUDGMENT_TIMEOUT_MS;
  const maxObservationBytes =
    boundedInt(agent?.maxObservationBytes, `${label}.maxObservationBytes`, 1_024, 16_777_216) ??
    DEFAULT_OBSERVATION_BYTES;
  const maxInputTokens =
    boundedInt(agent?.maxInputTokens, `${label}.maxInputTokens`, 1, 1_000_000) ?? DEFAULT_INPUT_TOKENS;
  const maxContextBytes =
    boundedInt(agent?.maxContextBytes, `${label}.maxContextBytes`, MIN_CONTEXT_BYTES, MAX_CONTEXT_BYTES) ?? DEFAULT_CONTEXT_BYTES;

  const model = resolveCanonicalModel(agent?.model, executor?.model, label, 'model');
  return {
    executor,
    model,
    judge: resolveCanonicalModel(agent?.judge, executor?.judge, label, 'judge') ?? model,
    system: resolveSystem(agent?.system, label),
    tools: resolveToolEntries(agent?.tools, label, (message) => new ConfigurationError('INVALID_CONFIG', message)),
    maxSteps,
    maxModelCalls,
    judgmentTimeout,
    maxObservationBytes,
    maxInputTokens,
    context: validateContext(agent?.context, { maxContextBytes, maxInputTokens }, label),
    maxContextBytes,
    providerOptions: resolveProviderOptions(agent?.providerOptions, label),
  };
}

function checkAgentShape(value: unknown, label: string): AgentConfig | undefined {
  if (value === undefined) return undefined;
  if (isStepExecutor(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} is a StepExecutor (${JSON.stringify(value.name)}); an agents entry is an options object now, so pass it as ${label}: { executor, model, ... }`,
    );
  }
  if (looksLikeModel(value)) {
    const { provider, modelId } = value as { provider?: unknown; modelId: string };
    const named = typeof provider === 'string' ? `${provider}/${modelId}` : modelId;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} is a model instance (${named}); an agents entry is an options object, so write ${label}: { model: ... } with it`,
    );
  }
  if (!isRecord(value)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be an options object: ${label}: ${AGENT_SHAPE}`);
  }
  for (const key of Object.keys(value)) {
    const removed = REMOVED_AGENT_KEYS.get(key);
    if (removed !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', `${label}.${key} was removed: ${removed}`);
    }
    if (!AGENT_KEY_SET.has(key)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `unknown ${label} key "${key}"${didYouMean(key, AGENT_KEYS)}`,
      );
    }
  }
  return value;
}

function looksLikeModel(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate['specificationVersion'] === 'string' && typeof candidate['modelId'] === 'string';
}

export function missingModelError(name: string, needs = 'the agent requires a model'): AgentError {
  const key = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
  return new AgentError(
    'MODEL_UNAVAILABLE',
    `${needs}, and agents.${name} has none: set model on it to an AI SDK model instance, e.g. agents: { ${key}: { model: gateway('openai/gpt-6-luna-fast') } }`,
  );
}

function checkExecutor(value: unknown, label: string): StepExecutor {
  if (!isStepExecutor(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be a StepExecutor: any { name, runStep(context) }, such as createToolLoopExecutor(...) from e2e/agent`,
    );
  }
  return value;
}

function resolveSystem(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.system must be a string`);
  }
  return value;
}

const NO_TOOLS: Readonly<Record<string, AgentToolEntry>> = Object.freeze({});

export function resolveTools(value: unknown, label: string, invalid: (message: string) => Error): Readonly<Record<string, AgentTool>> {
  const entries = resolveToolEntries(value, label, invalid);
  checkPlainTools(entries, label, invalid);
  return entries;
}

export function checkPlainTools(entries: Readonly<Record<string, AgentToolEntry>>, label: string, invalid: (message: string) => Error): asserts entries is Readonly<Record<string, AgentTool>> {
  for (const [name, entry] of Object.entries(entries)) {
    if (typeof entry === 'function') throw invalid(`${label}.tools.${name} is a function; ${label} takes tools from defineTool only, since no services run for a tool factory to read`);
  }
}

function resolveToolEntries(value: unknown, label: string, invalid: (message: string) => Error): Readonly<Record<string, AgentToolEntry>> {
  if (value === undefined) return NO_TOOLS;
  if (!isRecord(value)) {
    throw invalid(`${label}.tools must be an object of tools by name, each from defineTool`);
  }
  const tools = obj(value);
  for (const [name, entry] of Object.entries(tools)) {
    const key = `${label}.tools.${name}`;
    if (typeof entry !== 'function') checkDefinedTool(entry, key, invalid);
    if (name === '__proto__') {
      throw invalid(`${key}: __proto__ cannot name a tool; rename it`);
    }
    if (GRAMMAR_TOOL_NAMES.has(name)) {
      throw invalid(`${key}: the ${name} tool name is reserved for the agent's own tools`);
    }
    const harness = HARNESS_TOOL_NAMES.get(name);
    if (harness !== undefined) {
      throw invalid(`${key}: the ${name} tool name is reserved for the tool the harness adds in ${harness}; rename it`);
    }
  }
  return tools as Readonly<Record<string, AgentToolEntry>>;
}

function checkDefinedTool(value: unknown, key: string, invalid: (message: string) => Error): asserts value is AgentTool {
  if (!isDefinedTool(value)) {
    throw invalid(`${key} was not created with defineTool; undeclared semantics are not trusted`);
  }
  if (typeof value.tool.execute !== 'function') {
    throw invalid(`${key} has no execute function`);
  }
}

const builtTools = new WeakMap<object, WeakMap<object, Readonly<Record<string, AgentTool>>>>();

export function resolveAgentTools(
  entries: Readonly<Record<string, AgentToolEntry>>,
  services: Readonly<Record<string, unknown>>,
  label: string,
): Readonly<Record<string, AgentTool>> {
  let byServices = builtTools.get(entries);
  if (byServices === undefined) {
    byServices = new WeakMap();
    builtTools.set(entries, byServices);
  }
  const built = byServices.get(services);
  if (built !== undefined) return built;

  const tools = Object.fromEntries(
    Object.entries(entries).map(([name, entry]) => [name, typeof entry === 'function' ? callToolFactory(entry, services, `${label}.tools.${name}`) : entry]),
  );
  byServices.set(services, tools);
  return tools;
}

export function checkAgentTools(
  agents: ReadonlyMap<string, ResolvedAgentConfig>,
  services: Readonly<Record<string, unknown>>,
): void {
  for (const [name, agent] of agents) resolveAgentTools(agent.tools, services, `agents.${name}`);
}

function callToolFactory(factory: AgentToolFactory, services: Readonly<Record<string, unknown>>, key: string): AgentTool {
  let returned: unknown;
  try {
    returned = factory({ services });
  } catch (cause) {
    throw new ConfigurationError('INVALID_CONFIG', `${key} threw while it built its tool: ${errorMessage(cause)}`, { cause });
  }
  if (isPromise(returned)) {
    returned.catch(() => undefined);
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${key} returned a promise; a tool factory returns its defineTool value synchronously, and the tool's execute function awaits the service`,
    );
  }
  checkDefinedTool(returned, key, (message) => new ConfigurationError('INVALID_CONFIG', message));
  return returned;
}

function resolveProviderOptions(value: unknown, label: string): ProviderOptions | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label}.providerOptions must be an object keyed by provider name`,
    );
  }
  const providers = obj(value);
  for (const [provider, options] of Object.entries(providers)) {
    if (!isRecord(options)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${label}.providerOptions.${provider} must be an object of provider options`,
      );
    }
  }
  return providers as ProviderOptions;
}

function isVisionMode(value: unknown): value is VisionMode {
  return typeof value === 'boolean' || value === 'only';
}

export function resolveVision(requested: unknown): VisionMode {
  if (requested === undefined) return false;
  if (!isVisionMode(requested)) throw new TestError('INVALID_ARGUMENT', "vision must be true, false, or 'only'");
  return requested;
}

export function isModelInstance(value: unknown): value is ModelInstance {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['specificationVersion'] === 'string' &&
    typeof candidate['provider'] === 'string' &&
    typeof candidate['modelId'] === 'string' &&
    typeof candidate['doGenerate'] === 'function'
  );
}

function resolveCanonicalModel(
  configured: ModelInstance | undefined,
  executorModel: ModelInstance | undefined,
  label: string,
  slot: 'model' | 'judge',
): ResolvedModel | undefined {
  const key = `${label}.${slot}`;
  if (executorModel === undefined) return resolveModel(configured, key);
  const own = resolveModel(executorModel, key) as ResolvedModel;
  if (configured === undefined) return own;
  const explicit = resolveModel(configured, key) as ResolvedModel;
  if (explicit.provider !== own.provider || explicit.id !== own.id) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${key} (${modelLabel(explicit)}) and the executor's own ${slot} (${modelLabel(own)}) differ; configure the ${slot} in one place`,
    );
  }
  return own;
}

function resolveModel(model: ModelInstance | undefined, label: string): ResolvedModel | undefined {
  if (model === undefined) return undefined;
  if (typeof model === 'string') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be an AI SDK model instance, not the string ${JSON.stringify(model)}: import a provider and construct the model, e.g. gateway(${JSON.stringify(model)}) from 'ai' or openrouter(${JSON.stringify(model)}) from '@openrouter/ai-sdk-provider'`,
    );
  }
  if (typeof model === 'function') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be an AI SDK model instance, not a function: call it with a model id, e.g. gateway('openai/gpt-6-luna-fast') from 'ai'`,
    );
  }
  if (!isModelInstance(model)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be an AI SDK model instance, e.g. gateway('openai/gpt-6-luna-fast') from 'ai'`,
    );
  }
  return { provider: model.provider, id: model.modelId, model };
}

function validateContext(
  context: unknown,
  limits: { readonly maxContextBytes: number; readonly maxInputTokens: number },
  agent: string,
): string | undefined {
  const label = `${agent}.context`;
  if (context === undefined) return undefined;
  if (typeof context !== 'string') {
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be a string`);
  }
  const bytes = new TextEncoder().encode(context).byteLength;
  if (bytes > limits.maxContextBytes) {
    const raise =
      limits.maxContextBytes < MAX_CONTEXT_BYTES ? `, raise it with ${agent}.maxContextBytes (up to ${MAX_CONTEXT_BYTES})` : '';
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} is ${bytes} bytes; the maximum is ${limits.maxContextBytes}${raise}`,
    );
  }
  const needed = bytes + INSTRUCTION_RESERVE + MIN_OBSERVATION_BYTES;
  if (needed > limits.maxInputTokens) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} is ${bytes} bytes, which leaves no room for the screen under ${agent}.maxInputTokens ${limits.maxInputTokens} (a request is counted in bytes); set ${agent}.maxInputTokens to at least ${needed}, more for dense screens`,
    );
  }
  return context;
}
