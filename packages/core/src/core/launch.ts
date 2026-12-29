import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { createAgentCacheContext, settleStagedTraces } from '../cache/context.ts';
import { storedRecordingsFor, type StoredRecordings } from '../cache/rekeyed.ts';
import { checkPlainTools, runLimits } from '../config/agent.ts';
import { envName } from '../config/secrets.ts';
import { resolveTargetIdentity } from '../config/targets.ts';
import { isCiMode, resolveAgents, resolveCacheConfig, resolveSecrets, type ResolvedConfig, type ResolvedTarget } from '../config/resolve.ts';
import type { EngineService } from '../engine/index.ts';
import { engineProblem, validateEngineOverrides } from '../engine/results.ts';
import type { SessionEvent } from '../engine/session.ts';
import { tell } from '../engine/session-routes.ts';
import { preparedBrand as prepared } from '../internal/brands.ts';
import { classifyErrors, ConfigurationError, E2EError, isE2EError, TestError } from '../internal/errors.ts';
import { describeType } from '../internal/objects.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { MAX_TIMER_MS, NEVER_ABORTS, cancelledError, waitAtMost, withAbort } from '../internal/time.ts';
import { localArtifacts } from '../run/artifacts.ts';
import { launchSession } from '../run/automation-session.ts';
import { createLaunchedContext } from '../run/context.ts';
import { checkContextName, checkOverrides, checkSignal, checkStorage } from '../run/context-options.ts';
import { cleanupFailure, hostOutput, throwClosingErrors, type ClosingFailure, type HostOutput } from '../run/host-lifecycle.ts';
import { redactOpening, redactOpeningError } from '../run/redact-opening.ts';
import { noteAppSecret, processSecrets, registerEngineRedactions, registerProviderKeys, shareLaunchSecrets } from '../run/secrecy.ts';
import { replayIdentity } from '../run/sessions.ts';
import { restoredStorage, restorableStorage } from '../run/storage-blob.ts';
import { startHost, type StandaloneHost } from '../run/standalone.ts';
import { ModelAdapters } from '../run/model-adapters.ts';
import type { CacheConfig, CacheMode, SecretsConfig } from '../types.ts';
import type { AgentsConfig } from '../types/agent-config.ts';
import type { Context, ContextOptions, EngineOverridesOf, LaunchEngine } from '../types/context.ts';
import { FailureWatch } from './internals.ts';

/** Settings shared by every client of a runtime. */
export interface PrepareOptions {
  /** Already running services by name. The caller owns their lifetime. */
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  /** Names the app under test. Recordings and storage are reused only for the same app. Defaults to the engine's `appIdentity`. */
  readonly appIdentity?: string | undefined;
  /** Isolates recordings and storage across environments. Defaults to test. */
  readonly environment?: 'test' | 'staging' | 'production' | undefined;
  /**
   * Secret values by name, at least 6 characters each. Read one with
   * `secrets.get(name)` and pass it to `fill` or an
   * agent's params; an agent receives it by name only. The values are
   * redacted from what `screen.tree()` and the agent read, and from the
   * errors a context throws. A locator read such as `textContent()` returns
   * the page's text as it is. A value is a string or, as in `config.secrets`,
   * a function that returns one; given here, it wins over an
   * `E2E_SECRET_<NAME>` variable of the same name.
   */
  readonly secrets?: SecretsConfig | undefined;
  /**
   * The agents `context.agent` runs, as `e2e.config.ts` declares them:
   * `{ default: { model } }`. The AI SDK loads on the first agent call, not
   * before.
   */
  readonly agents?: AgentsConfig | undefined;
  /** The replay cache of `agent.act`, as `e2e.config.ts` declares it; default `'off'`. */
  readonly cache?: CacheConfig | CacheMode | undefined;
  /** Shows the browser window; default false. Devices ignore it. */
  readonly headed?: boolean | undefined;
  /**
   * Default timeout of one operation in milliseconds: an action, a wait, a
   * read, `screen.navigate()` or `app.open()`, and the engine's start.
   * Without it an action, a wait, or a read gets 30000, a navigation or an
   * open 120000, and the engine's start 60000. An agent step has its own, `act`'s
   * `timeout`.
   */
  readonly timeout?: number | undefined;
  /**
   * Where screenshots, downloads, and recordings are written, from `cwd`.
   * Default: a fresh directory under the system temp directory, deleted
   * when the context or its prepared engine closes.
   */
  readonly artifactsDir?: string | undefined;
  /** The directory upload paths and relative files resolve against, `artifactsDir` and the cache directory included; default `process.cwd()`. */
  readonly cwd?: string | undefined;
  /**
   * What happened outside operations, on any context:
   * - `notice`: progress such as provisioning, downloads, device leases.
   * - `console`, `pageError`, `network`, `system`, `navigation`: what the app
   *   did on its own.
   * - `error`: a failure the engine met on a path no call awaited, such as a
   *   throwing route handler, as a copy without its `cause`. The error can
   *   fail a call already in progress. Otherwise, the next call into that
   *   context fails before it reaches the engine. If the error is still
   *   pending at dispose, disposal fails.
   *
   * Every event arrives with the configured secrets redacted. What it throws is ignored.
   */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
}

export type LaunchOptions<Overrides extends object = object> = PrepareOptions & ContextOptions<Overrides>;

type ServiceSetter<E> = E extends EngineService<infer Name, infer Value> ? (services: Readonly<Record<Name, Value>>) => void : never;

type RuntimeOptions<E, Options> = [ServiceSetter<E>] extends [never]
  ? [options?: Options]
  : [options: Options & { readonly services: ServiceSetter<E> extends (services: infer Services) => void ? Services : never }];

type LaunchArgs<E> = [E] extends [PreparedEngine<infer Engine extends LaunchEngine>]
  ? [options?: ContextOptions<EngineOverridesOf<Engine>>]
  : RuntimeOptions<E, LaunchOptions<EngineOverridesOf<E>>>;

type LaunchedEngine<E> = E extends PreparedEngine<infer Engine extends LaunchEngine> ? Engine : Extract<E, LaunchEngine>;

const CLIENT_KEYS = ['name', 'overrides', 'storage', 'signal'];
const RUNTIME_KEYS = ['services', 'appIdentity', 'environment', 'secrets', 'agents', 'cache', 'headed', 'timeout', 'artifactsDir', 'cwd', 'onEvent'];

/** A process-local owner. Nothing starts before its first launch. */
export interface PreparedEngine<E extends LaunchEngine> extends AsyncDisposable {
  readonly [prepared]: { readonly engine: E; open(client: ContextOptions): Promise<Context> };
  dispose(): Promise<void>;
}

/** Share one runtime across independent clients until the owner closes. */
export function prepare<E extends LaunchEngine>(engine: E, ...args: NoInfer<RuntimeOptions<E, PrepareOptions>>): PreparedEngine<E>;
export function prepare<E extends LaunchEngine>(engine: E, options: PrepareOptions = {}): PreparedEngine<E> {
  checkEngine(engine, 'prepare', options.services);
  registerEngineRedactions([engine]);
  rejectUnknownOptions('prepare', options, RUNTIME_KEYS);
  if (Object.keys(options.secrets ?? {}).length > 0) noteAppSecret();
  const startup = new AbortController();
  const startupCleanup: ClosingFailure[] = [];
  const opening = new Map<Promise<Context>, AbortController>();
  let running: Family | undefined;
  let started: Promise<Family> | undefined;
  let closing: Promise<void> | undefined;

  const open = async (client: ContextOptions): Promise<Context> => {
    if (closing !== undefined) throw cancelledError();
    const { signal } = client;
    if (started === undefined) {
      const resolved = resolveLaunchConfig(engine, options, client);
      started = startFamily(options, resolved, { signal: startup.signal, errors: startupCleanup }).then((family) => {
        running = family;
        return family;
      });
    } else if (client.overrides !== undefined) {
      try { validateEngineOverrides(engine, client.overrides); }
      catch (cause) { throw redactOpeningError(cause); }
    }
    const startupSignal = signal ? AbortSignal.any([signal, startup.signal]) : startup.signal;
    const family = await withAbort(started, startupSignal, cancelledError);
    if (closing !== undefined) throw cancelledError();
    const controller = new AbortController();
    const clientSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
    const own: ContextLifetime = { dedicated: false };
    const pending = openClient(family, { ...client, signal: clientSignal }, own);
    opening.set(pending, controller);
    const settled = () => opening.delete(pending);
    void pending.then(settled, settled);
    return withAbort(pending, controller.signal, cancelledError);
  };

  const dispose = (): Promise<void> => {
    closing ??= Promise.resolve().then(async () => {
      if (!running) startup.abort();
      for (const controller of opening.values()) controller.abort(contextDisposed());
      const family = await started?.catch(() => undefined);
      if (!family) return throwClosingErrors(startupCleanup, 'closing the prepared engine');
      await Promise.allSettled(opening.keys());
      const results = await Promise.allSettled([...family.open].map((own) => closeContext(family, own)));
      const errors: ClosingFailure[] = results.flatMap((result) => result.status === 'rejected' ? classifyErrors(result.reason) : []);
      errors.push(...await disposeFamily(family));
      throwClosingErrors(errors, 'closing the prepared engine');
    });
    return closing;
  };
  return Object.freeze({ [prepared]: { engine, open }, dispose, [Symbol.asyncDispose]: dispose });
}

/** Open one isolated context on a fresh or explicitly shared engine. */
export function launch<E extends LaunchEngine | PreparedEngine<LaunchEngine>>(engine: E, ...args: NoInfer<LaunchArgs<E>>): Promise<Context<LaunchedEngine<E>>>;
export async function launch(engine: LaunchEngine | PreparedEngine<LaunchEngine>, options: LaunchOptions = {}): Promise<Context> {
  if (typeof engine === 'object' && engine !== null && prepared in engine) {
    rejectUnknownOptions('launch', options, CLIENT_KEYS);
    return engine[prepared].open(checkClient(options));
  }
  checkEngine(engine, 'launch', options.services);
  rejectUnknownOptions('launch', options, [...CLIENT_KEYS, ...RUNTIME_KEYS]);
  const client = checkClient(options);
  const resolved = resolveLaunchConfig(engine, options, client);
  const family = await startFamily(options, resolved, { client });
  return openClient(family, client, { dedicated: true });
}

function checkEngine(engine: LaunchEngine, api: 'launch' | 'prepare', services: PrepareOptions['services']): void {
  if (typeof engine !== 'object' || engine === null) {
    const got = typeof engine === 'function' ? 'a function' : describeType(engine);
    throw new TestError('INVALID_ARGUMENT', `${api} takes an engine as its first argument and got ${got}: call the engine's factory, such as ${api}(web({ app: { url } })) with web from @e2e-dev/web/engine`);
  }
  const problem = engineProblem(engine);
  if (problem !== undefined) {
    throw new TestError('INVALID_ARGUMENT', `${api} takes an engine as its first argument (${problem})`);
  }
  const { service } = engine;
  if (service !== undefined && (services == null || !Object.hasOwn(services, service))) {
    throw new ConfigurationError('INVALID_CONFIG', `${api}() with engine "${engine.name}" needs services.${service}. Pass its resolved value in the options`);
  }
}

function checkClient(options: ContextOptions): ContextOptions {
  if (options.name !== undefined) checkContextName(options.name, 'launch()');
  checkSignal('launch', options.signal);
  if (options.signal?.aborted === true) throw new E2EError('infrastructure', 'CANCELLED', 'launch was cancelled before it started');
  return {
    name: options.name,
    signal: options.signal,
    storage: checkStorage('launch', options.storage),
    overrides: checkOverrides('launch', options.overrides),
  };
}

interface Family {
  readonly host: StandaloneHost;
  readonly hostId: string;
  readonly recordings: StoredRecordings | undefined;
  readonly timeout: number | undefined;
  readonly output: HostOutput;
  readonly withdrawSecrets: () => void;
  readonly open: Set<ContextLifetime>;
  readonly lostCleanups: ClosingFailure[];
}

interface ContextLifetime {
  readonly dedicated: boolean;
  closeAttempt?: () => Promise<ClosingFailure[]>;
  closing?: Promise<void>;
}

type LaunchConfig = { target: ResolvedTarget; config: ResolvedConfig; withdrawSecrets: () => void };

function resolveLaunchConfig(engine: LaunchEngine, options: PrepareOptions, { storage, overrides }: ContextOptions): LaunchConfig {
  const { timeout } = options;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_TIMER_MS)) {
    throw new TestError('INVALID_ARGUMENT', `launch timeout must be a positive integer number of milliseconds at most ${MAX_TIMER_MS}`);
  }
  const projectRoot = path.resolve(options.cwd ?? process.cwd());
  let withdrawSecrets: (() => void) | undefined;
  try {
    const env = process.env;
    registerProviderKeys(env);
    const secrets = options.secrets === undefined ? undefined : Object.fromEntries(
      Object.entries(options.secrets).map(([name, value]) => [name, value === undefined ? env[envName('E2E_SECRET', name)] : value]),
    );
    const { platform } = engine;
    const auth = resolveSecrets(secrets === undefined ? {} : { secrets }, env);
    registerEngineRedactions([engine], auth.allSecrets);
    withdrawSecrets = shareLaunchSecrets(auth.allSecrets);
    if (overrides !== undefined) validateEngineOverrides(engine, overrides);
    const target = { name: platform, platform, engine, ...resolveTargetIdentity(engine, projectRoot, options) };
    const agents = resolveAgents(options.agents, undefined);
    for (const [name, agent] of agents.agents) {
      checkPlainTools(agent.tools, `agents.${name}`, (message) => new ConfigurationError('INVALID_CONFIG', message));
    }
    const ci = isCiMode(env);
    const { cache } = resolveCacheConfig(options.cache ?? 'off', ci, projectRoot, {}, env);
    if (storage !== undefined) restorableStorage('launch()', storage, target);
    return {
      target, withdrawSecrets,
      config: {
        ...auth, ...agents, limits: runLimits(agents.agents.values()), ci, cache,
        projectRoot, timeout: 120_000, cleanupTimeout: 30_000,
        launchTimeout: timeout ?? 60_000, actionTimeout: timeout ?? 30_000, assertionTimeout: timeout ?? 5_000,
      },
    };
  } catch (cause) {
    const error = redactOpeningError(cause);
    withdrawSecrets?.();
    throw error;
  }
}

async function startFamily(
  options: PrepareOptions,
  { config, target, withdrawSecrets }: LaunchConfig,
  owner: { signal: AbortSignal; errors: ClosingFailure[] } | { client: ContextOptions },
): Promise<Family> {
  const { artifactsDir, timeout, headed, onEvent: listener } = options;
  const cleanup = 'errors' in owner ? owner.errors : [];
  let output: HostOutput | undefined;
  try {
    const dir = artifactsDir === undefined ? undefined : path.resolve(config.projectRoot, artifactsDir);
    output = await hostOutput(dir, (message) => {
      if (listener) tell(listener, { type: 'notice', message });
      else process.emitWarning(message);
    });
    const recordings = storedRecordingsFor(config.cache);
    const onEvent = listener === undefined ? undefined : (event: SessionEvent) => tell(listener, event);
    const hostId = randomBytes(12).toString('hex');
    const host = await redactOpening(() => startHost({
      config, target, headed: headed ?? false, onEvent, services: options.services,
      ...('client' in owner
        ? { signal: NEVER_ABORTS, startupSignal: owner.client.signal, overrides: owner.client.overrides }
        : { signal: owner.signal }),
      onStartupCleanup: (error) => cleanup.push(error),
      ...(onEvent === undefined ? {} : { notice: (_target: string, message: string) => onEvent({ type: 'notice', message }) }),
    }));
    return { host, hostId, output, withdrawSecrets, recordings, timeout, open: new Set(), lostCleanups: [] };
  } catch (cause) {
    await output?.remove();
    withdrawSecrets();
    if ('client' in owner && cleanup.length > 0) {
      const errors = cleanup.map(({ category, code, message }) => new E2EError(category, code, message));
      throw launchFailure(cause, errors);
    }
    throw cause;
  }
}

function launchFailure(cause: unknown, cleanup: readonly ClosingFailure[]): AggregateError {
  const message = cause instanceof Error ? cause.message : String(cause);
  const failure = new AggregateError([cause, ...cleanup], `launch() failed, and so did closing what it opened: ${message}`, { cause });
  return isE2EError(cause) ? Object.assign(failure, { code: cause.code }) : failure;
}

async function openClient(family: Family, options: ContextOptions, own: ContextLifetime): Promise<Context> {
  family.open.add(own);
  try {
    return await openSession(family, own, options);
  } catch (cause) {
    try {
      await closeContext(family, own, true);
    } catch (cleanup) {
      throw launchFailure(cause, classifyErrors(cleanup));
    }
    throw cause;
  }
}

function closeContext(family: Family, own: ContextLifetime, failedToOpen = false): Promise<void> {
  own.closing ??= Promise.resolve().then(async () => {
    const errors: ClosingFailure[] = await own.closeAttempt?.().catch(classifyErrors) ?? [];
    family.open.delete(own);
    if (own.dedicated) {
      errors.push(...await disposeFamily(family));
    } else if (failedToOpen) {
      family.lostCleanups.push(...errors);
      return;
    }
    throwClosingErrors(errors, 'disposing of the context');
  });
  return own.closing;
}

async function disposeFamily(family: Family): Promise<ClosingFailure[]> {
  try {
    return [...family.lostCleanups, ...await family.host.close()];
  } finally {
    await family.output.remove();
    family.withdrawSecrets();
  }
}

function contextDisposed(): E2EError {
  return new E2EError('infrastructure', 'CANCELLED', 'the context is disposed of');
}

async function openSession(family: Family, own: ContextLifetime, options: ContextOptions): Promise<Context> {
  const { config, target } = family.host;
  const { storage, signal = NEVER_ABORTS } = options;
  if (options.name && processSecrets.redact(options.name) !== options.name) throw new TestError('INVALID_ARGUMENT', 'launch() name must not contain a secret');
  const dispose = (): Promise<void> => closeContext(family, own);
  if (storage !== undefined) restorableStorage('launch()', storage, target);
  const failures = new FailureWatch();
  const opened = await redactOpening(() => launchSession(family.host, {
    output: ({ id }) => localArtifacts(path.join(family.output.dir, 'results', 'core', `host-${family.hostId}-${id}`), id),
    signal,
    overrides: options.overrides,
    onProgress: failures.onProgress,
    cancelsOnClose: {
      closed: contextDisposed,
      cut: (call) => new E2EError('infrastructure', 'CANCELLED', `the context was disposed of while ${call} was running`),
    },
    redactThrown: true,
    ...(storage === undefined ? {} : { state: async () => restoredStorage('launch()', storage, target) }),
    createCache: () => config.cache.mode === 'off' ? undefined : createAgentCacheContext({
      cache: config.cache,
      projectRoot: config.projectRoot,
      projectId: '@e2e-dev/core',
      testId: `core:${options.name ?? 'default'}`,
      target: replayIdentity(target, options.overrides),
      recordings: family.recordings,
    }),
    models: new ModelAdapters(),
  }));
  opened.steps.limitHistory();
  own.closeAttempt = async () => {
    const settlement = opened.budget.signal.aborted ? undefined : failures.settlement(opened.steps);
    opened.cancel();
    const errors: ClosingFailure[] = [];
    const { cache } = opened.environment;
    if (cache) {
      try { await waitAtMost(settleStagedTraces(cache, settlement), config.cleanupTimeout); }
      catch (cause) { errors.push(cleanupFailure(cause)); }
    }
    return [...errors, ...await opened.close()];
  };
  failures.watch(opened.steps);
  if (family.timeout !== undefined) {
    opened.agentRuntime.engine.setDefaultTimeouts({ action: family.timeout, assertion: family.timeout, lifecycle: family.timeout });
  }
  const context = await redactOpening(async () => createLaunchedContext(opened.client.context, () => opened.client.agent, dispose));
  if (opened.signal.aborted) {
    throw new E2EError('infrastructure', 'CANCELLED', 'the context was cancelled while it was opening');
  }
  return Object.freeze(context);
}
