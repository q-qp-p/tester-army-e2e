import { createRequire } from 'node:module';
import { BUILT_IN_AGENT, BUILT_IN_CAPABILITIES } from '../agent/agent-brand.ts';
import { prepareObservation, type NodeRedaction } from '../agent/observation.ts';
import type { AgentContext, AgentSelection } from '../agent/invocation.ts';
import type { ExecutorAttempt, StepExecutor } from '../agent/executor.ts';
import type { AgentCacheContext } from '../cache/context.ts';
import { preloadModelAdaptersIfNeeded, type ModelAdapters } from './model-adapters.ts';
import type { EngineExtension, EngineStepFactory } from '../engine/index.ts';
import type { TargetSession } from '../engine/surface.ts';
import type { DebugTrace } from '../internal/debug.ts';
import { didYouMean } from '../internal/suggest.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import { resolveSecretValue, sessionLedger } from './secrecy.ts';
import { appLifecycle, createApp, type AppLifecycle } from './app.ts';
import { engineStepFactory } from './engine-steps.ts';
import { lazily, pinnedEngine } from './screen-lifecycle.ts';
import { createSessionContext, ownScreen, type OwnerlessContext, type ScreenExtender } from './context.ts';
import type { AttemptBudget } from './budget.ts';
import { LocatorEngine } from '../locator/engine.ts';
import { createScreen, type ScreenContext, type SecretResolver } from '../locator/screen.ts';
import { resolveAgentTools, resolveTools } from '../config/agent.ts';
import type { ResolvedAgentConfig, ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import type { AgentTool, App, Agent, Screen } from '../types.ts';
import type { StepRecord, StepRecorder } from './steps.ts';

export interface ArtifactSink {
  readonly dir: string;
  readonly downloadSignal?: AbortSignal;
  register(
    kind: 'screenshot' | 'video' | 'download' | 'log',
    relativePath: string,
    options?: ArtifactRegistration,
  ): string;
  link(url: string, options: ArtifactLink): string;
}

export interface ArtifactLink {
  readonly mediaType: string;
  readonly startedAt: string;
  readonly actor?: string | undefined;
  readonly stepId?: string | undefined;
  readonly recording?: boolean;
}

export interface ArtifactRegistration {
  readonly startedAt?: string;
  readonly actor?: string;
  readonly stepId?: string;
  readonly recording?: boolean;
  readonly missing?: boolean;
  readonly redaction?: 'complete' | 'incomplete';
}

export interface ClientEnvironment {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  readonly budget: AttemptBudget;
  readonly runId: string;
  readonly attemptId: string;
  readonly attempt: ExecutorAttempt;
  readonly artifacts: ArtifactSink;
  readonly priorSteps: () => readonly StepRecord[];
  readonly agentContext: string | undefined;
  readonly agent?: string | undefined;
  readonly cache?: AgentCacheContext;
  readonly debug?: DebugTrace;
  readonly models: ModelAdapters;
  readonly services?: Readonly<Record<string, unknown>> | undefined;
}

export interface Client {
  readonly context: OwnerlessContext;
  readonly app: App;
  readonly screen: Screen;
  readonly services: Readonly<Record<string, unknown>>;
  readonly agent: Agent;
  readonly agentRuntime: AgentContext;
  readonly actionTimeout: () => number;
}

interface ScreenWiring {
  readonly session: TargetSession;
  readonly budget: AttemptBudget;
  readonly runId: string;
  readonly attemptId: string;
  readonly config: ResolvedConfig;
  readonly steps: StepRecorder;
  readonly secrets: SecretResolver;
  readonly artifacts: ArtifactSink;
  readonly redaction: NodeRedaction;
}

export function createScreenContext(wiring: ScreenWiring): ScreenContext {
  const { config, steps } = wiring;
  const engine = LocatorEngine.create({
    session: wiring.session,
    budget: wiring.budget,
    runId: wiring.runId,
    attemptId: wiring.attemptId,
    actionTimeout: config.actionTimeout,
    assertionTimeout: config.assertionTimeout,
    recordEvent: (event) => steps.recordEvent(event),
    redact: (text) => steps.redactText(text),
  });
  return {
    engine,
    steps,
    secrets: wiring.secrets,
    artifacts: wiring.artifacts,
    projectRoot: config.projectRoot,
    appBase: wiring.session.baseUrl?.href,
    renderTree: (observation) =>
      prepareObservation(observation, {
        redact: wiring.redaction.redact,
        redactCut: wiring.redaction.redactCut,
        maxBytes: config.limits.maxObservationBytes,
        appOrigin: wiring.session.baseUrl?.origin,
      }).text,
  };
}

export function pinnedScreenContext(context: ScreenContext): ScreenContext {
  return context.engine.session.windows.addressable ? { ...context, engine: pinnedEngine(context.engine) } : context;
}

function clientSurface(environment: EngineMemberEnvironment) {
  const ledger = sessionLedger(environment.session, environment.config.allSecrets);
  const secrets: SecretResolver = {
    resolve: (secret) => resolveSecretValue(secret, environment.config, ledger),
  };

  const screenContext = createScreenContext({
    session: environment.session,
    budget: environment.budget,
    runId: environment.runId,
    attemptId: environment.attemptId,
    config: environment.config,
    steps: environment.steps,
    secrets,
    artifacts: environment.artifacts,
    redaction: ledger,
  });
  const { engine } = screenContext;
  const extension = lazily(() => environment.session.extend(engineStepFactory(environment, engine), createScreen(screenContext)));

  const pinned = pinnedScreenContext(screenContext);
  const screenExtension = engineScreenExtender(extension, (over) => engineStepFactory(environment, over), environment.target);
  const lifecycleOf = (over: LocatorEngine): AppLifecycle => appLifecycle(environment, over);
  const screen = lazily(() => ownScreen(pinned, screenExtension, lifecycleOf));
  const app = lazily(() => createApp(lifecycleOf(pinned.engine), extension()?.app));
  const context = lazily(() => createSessionContext({
    platform: environment.target.platform,
    screen: screen(),
    app,
    base: screenContext,
    lifecycle: lifecycleOf,
    members: () => extension()?.context ?? {},
    metadata: () => extension()?.metadata,
    screenExtension,
  }));
  return { ledger, secrets, engine, extension, screen, app, context };
}

let agentFixtureFactory: (typeof import('../agent/index.ts'))['createAgentFixture'] | undefined;

export async function preloadAgentIfNeeded(): Promise<void> {
  await preloadModelAdaptersIfNeeded();
  if (agentFixtureFactory === undefined && process.features.require_module === false) {
    ({ createAgentFixture: agentFixtureFactory } = await import('../agent/index.ts'));
  }
}

function loadAgentFixture(): (typeof import('../agent/index.ts'))['createAgentFixture'] {
  agentFixtureFactory ??= (createRequire(import.meta.url)('@e2e-dev/core/lib/agent/index') as typeof import('../agent/index.ts')).createAgentFixture;
  return agentFixtureFactory;
}

export function createClient(environment: ClientEnvironment): Client {
  const { ledger, secrets, engine, extension, screen, app, context } = clientSurface(environment);
  const { config } = environment;
  const attemptAgentName = environment.agent ?? config.agentNames[0]!;
  const selections = new Map<string, AgentSelection>();
  const select = (requested: string | undefined): AgentSelection => {
    if (requested !== undefined && (typeof requested !== 'string' || requested === '')) {
      throw new TestError('INVALID_ARGUMENT', 'agent must be the name of a configured agent');
    }
    const name = requested ?? attemptAgentName;
    const cached = selections.get(name);
    if (cached !== undefined) return cached;
    const resolved = config.agents.get(name);
    if (resolved === undefined) {
      throw new TestError(
        'INVALID_ARGUMENT',
        `unknown agent "${name}"; configured: ${[...config.agents.keys()].join(', ')}${didYouMean(name, [...config.agents.keys()])}`,
      );
    }
    environment.models.preflight(resolved, name, environment.cache !== undefined);
    const services = environment.services ?? {};
    const tools = () => agentRuntime.withEngineTools(resolveAgentTools(resolved.tools, services, `agents.${name}`), `agents.${name}`);
    const selection: AgentSelection = {
      name,
      config: resolved,
      executor: resolved.executor ?? lazyBuiltInAgent(resolved, tools),
      customExecutor: resolved.executor !== undefined,
      judge: lazily(() => environment.models.judge(resolved, name, environment.attempt)),
      agentContext: joinAgentContext(resolved.context, environment.agentContext),
      ...(resolved.executor === undefined ? { tools } : {}),
    };
    selections.set(name, selection);
    return selection;
  };

  const agentRuntime: AgentContext = {
    engine,
    steps: environment.steps,
    select,
    reportUnservedModel: environment.models.unservedModel,
    config: environment.config,
    target: {
      name: environment.target.name,
      platform: environment.target.platform,
      verbs: environment.session.verbs,
      tapModifiers: environment.session.tapModifiers,
    },
    attempt: environment.attempt,
    priorSteps: environment.priorSteps,
    secrets,
    redact: ledger.redact,
    redactCut: ledger.redactCut,
    artifacts: environment.artifacts,
    ...(environment.cache !== undefined ? { cache: environment.cache } : {}),
    ...(environment.debug !== undefined ? { debug: environment.debug } : {}),
    withEngineTools: (project, label) => withEngineTools(project, extension()?.agentTools, environment.target.engine.name, label),
  };

  const agent = lazily(() => {
    return loadAgentFixture()(agentRuntime);
  });
  return {
    agentRuntime,
    get agent() { return agent(); },
    get app() { return app(); },
    get screen() { return screen().screen; },
    get context() { return context(); },
    services: environment.services ?? {},
    actionTimeout: () => engine.actionTimeout,
  };
}

export function engineScreenExtender(extension: () => EngineExtension | undefined, stepOf: (engine: LocatorEngine) => EngineStepFactory, target: Pick<ResolvedTarget, 'engine'>): ScreenExtender {
  const engineName = target.engine.name;
  const checked = <T>(value: T, hook: string, kind: 'object' | 'function', what: string): T => {
    if (typeof value !== kind || value === null) throw new ConfigurationError('INVALID_CONFIG', `engine ${engineName}: extend().${hook} must return ${what}`);
    return value;
  };
  return (own) => {
    const declared = extension();
    if (declared === undefined) return {};
    const step = stepOf(own.engine);
    const { keyboard, screen } = declared;
    return {
      keyboard: keyboard === undefined ? undefined : (core) => checked(keyboard(core, step), 'keyboard', 'object', 'an object of keys'),
      members: screen === undefined ? undefined : (built) => checked(screen(built, step), 'screen', 'object', 'an object of members'),
    };
  };
}

function withEngineTools(
  project: Readonly<Record<string, AgentTool>>,
  engineTools: Readonly<Record<string, AgentTool>> | undefined,
  engineName: string,
  label: string,
): Readonly<Record<string, AgentTool>> {
  if (engineTools === undefined) return project;
  const checked = resolveTools(engineTools, `engine ${engineName}'s extend().agentTools`, (message) => new ConfigurationError('INVALID_CONFIG', message));
  for (const name of Object.keys(checked)) {
    if (Object.hasOwn(project, name)) {
      throw new ConfigurationError('INVALID_CONFIG', `${label}.tools.${name}: engine ${engineName} offers the agent a tool of that name; rename it`);
    }
  }
  return { ...project, ...checked };
}

type EngineMemberEnvironment = Pick<ClientEnvironment, 'config' | 'target' | 'session' | 'steps' | 'budget' | 'runId' | 'attemptId' | 'artifacts'>;

export interface EngineMembers {
  readonly engine: LocatorEngine;
  readonly context: OwnerlessContext;
  readonly app: App;
}

export function createEngineMembers(environment: EngineMemberEnvironment): EngineMembers {
  const { engine, context, app } = clientSurface(environment);
  return { engine, context: context(), app: app() };
}

function lazyBuiltInAgent(config: ResolvedAgentConfig, tools: () => Readonly<Record<string, AgentTool>>): StepExecutor {
  let executor: StepExecutor | undefined;
  return {
    ...BUILT_IN_AGENT,
    ...BUILT_IN_CAPABILITIES,
    async runStep(context) {
      if (executor === undefined) {
        const { createBuiltInAgent } = await import('../agent/default-agent.ts');
        executor = createBuiltInAgent({ system: config.system, tools: tools() });
      }
      return executor.runStep(context);
    },
  };
}

function joinAgentContext(
  configContext: string | undefined,
  testContext: string | undefined,
): string | undefined {
  const parts = [configContext, testContext].filter(
    (part): part is string => part !== undefined && part.trim() !== '',
  );
  return parts.length === 0 ? undefined : parts.join('\n');
}
