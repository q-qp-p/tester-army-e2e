import { MAX_PARAMS_BYTES } from '@e2e-dev/core/lib/agent/act-validation';
import { fixtureNames } from '../collect/fixture-names.ts';
import type { ModuleRegistration, RegisteredTest, TestBody } from '../collect/registry.ts';
import { selectTargets } from '../collect/select.ts';
import { discoverConfig, loadConfigModule, missingConfigError } from '../config/load.ts';
import { type ResolvedConfig, type ResolvedCredential, type ResolvedTarget } from '../config/project.ts';
import { resolveConfig } from '../config/resolve-run.ts';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { preloadBuiltinReportersIfNeeded } from '../report/builtin.ts';
import { builtinId } from '../report/builtin-id.ts';
import type { ReportExplore } from '../report/build.ts';
import { validateChangedSince } from '../run/changes.ts';
import type { RunEventSink } from '../run/events.ts';
import type { RunnerOutput } from '../run/process-output.ts';
import { run, type RunOutcome } from '../run/runner.ts';
import { processSecrets, staticOutputLedger, staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import type { RecordingMode } from '../types/project.ts';
import type { BuiltinReporter, E2EConfig } from '../run-types.ts';
import { createExploreBody } from './body.ts';
import { STEP_BOUNDS, TIMEOUT_BOUNDS } from './bounds.ts';
import { changeContext, readExploreChange, type ChangeBrief, type ExploreChange } from './change.ts';
import { readPullRequest } from './pull-request.ts';
import { resolveExplorer } from './executor.ts';
import { signedInContext, type PlanAccount } from './plan.ts';
import { ExploreState } from './state.ts';

const DEFAULT_GOAL = 'Explore the app and find bugs';
const DEFAULT_CHANGE_GOAL = 'Explore what this change affects and find bugs in it';
const MAX_GOAL_CHARS = 2_000;
const STEP_TIMEOUT_MS = 240_000;
const TIMEOUT_GRACE_MS = 60_000;
const EXPLORE_FILE = 'explore';
const MAX_CREDENTIAL_BYTES = MAX_PARAMS_BYTES / 4;

export interface ExploreOptions {
  readonly goal?: string | undefined;
  readonly cwd?: string | undefined;
  readonly configPath?: string | undefined;
  readonly target?: string | undefined;
  readonly agent?: string | undefined;
  readonly session?: string | undefined;
  readonly changedSince?: string | undefined;
  readonly maxSteps?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly headed?: boolean | undefined;
  readonly reporters?: readonly BuiltinReporter[] | undefined;
  readonly output?: string | undefined;
  readonly debug?: boolean | undefined;
  readonly aiTrace?: boolean | undefined;
  readonly trace?: RecordingMode | undefined;
  readonly video?: RecordingMode | undefined;
  readonly interruptSignal?: AbortSignal | undefined;
  readonly forceSignal?: AbortSignal | undefined;
  readonly catchUncaught?: boolean | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly rawConfig?: E2EConfig | undefined;
  readonly notice?: ((message: string) => void) | undefined;
  readonly onEvent?: RunEventSink | undefined;
  readonly quiet?: boolean | undefined;
  readonly processOutput?: RunnerOutput | undefined;
}

export interface ExploreOutcome extends RunOutcome {
  readonly explore: ReportExplore;
}

export async function explore(options: ExploreOptions = {}): Promise<ExploreOutcome> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const earlyNotices: string[] = [];
  const notice = options.notice ?? ((message: string) => void earlyNotices.push(message));
  const givenGoal = validGoal(options.goal);
  validateChangedSince(options.changedSince);
  const budgets = {
    maxSteps: resolveBounded(options.maxSteps, STEP_BOUNDS, 'maxSteps'),
    timeoutMs: resolveBounded(options.timeoutMs, TIMEOUT_BOUNDS, 'timeout'),
  };

  if (options.quiet !== true) options.processOutput?.leaveStdout();
  const loadConfig = async (): Promise<{ raw: E2EConfig; projectRoot: string; configPath: string | undefined; resolved: ResolvedConfig }> => {
    await preloadBuiltinReportersIfNeeded();
    const { raw, projectRoot, configPath } = await loadRawConfig(options, cwd);
    const resolved = resolveConfig(raw, {
      projectRoot,
      ...(configPath === undefined ? {} : { configPath }),
      env,
      cli: {
        ...(options.agent === undefined ? {} : { agents: [options.agent] }),
        ...(options.output === undefined ? {} : { output: options.output }),
      },
    });
    if (resolved.reporters.some((reporter) => builtinId(reporter) === 'json')) options.processOutput?.leaveStdout();
    return { raw, projectRoot, configPath, resolved };
  };
  const { raw, projectRoot, configPath, resolved } = await (options.processOutput === undefined
    ? loadConfig()
    : options.processOutput.withholdDuring(loadConfig));
  const target = pickTarget(resolved.targets, options.target, notice);
  const change = await exploreChange(options.changedSince, projectRoot, env, resolved.allSecrets, options.interruptSignal, notice);
  const goal = givenGoal ?? (change === undefined ? DEFAULT_GOAL : DEFAULT_CHANGE_GOAL);
  const accounts = credentialAccounts(resolved.credentials);
  const agentName = resolved.agentNames[0]!;
  if (agentName !== 'default') notice(`exploring with agent "${agentName}"`);

  const state = new ExploreState(redactGoal(goal, resolved.allSecrets), budgets, { change: change?.report, redact: processSecrets.redact });
  const explorer = resolveExplorer({ state, agentName, entry: raw.agents?.[agentName], resolved: resolved.agent, notice });
  const explorerAgents = new Map(resolved.agents).set(agentName, explorer);
  const { maxDuration: _maxDuration, ...runConfig } = raw;
  const outcome = await run({
    cwd: projectRoot,
    configPath,
    rawConfig: runConfig,
    agent: options.agent,
    env,
    tests: {
      file: EXPLORE_FILE,
      registration: exploreRegistration(state, {
        accounts,
        session: options.session,
        brief: change?.brief,
        skippable: change?.brief.complete === true && givenGoal === undefined,
      }),
      agents: explorerAgents,
      explore: state,
      notices: earlyNotices,
    },
    targetIds: [target.name],
    headed: options.headed,
    reporters: options.reporters,
    output: options.output,
    debug: options.debug,
    aiTrace: options.aiTrace,
    trace: options.trace,
    video: options.video,
    interruptSignal: options.interruptSignal,
    forceSignal: options.forceSignal,
    catchUncaught: options.catchUncaught,
    onEvent: options.onEvent,
    quiet: options.quiet,
    processOutput: options.processOutput,
  });
  return { ...outcome, explore: state.snapshot() };
}

async function loadRawConfig(options: ExploreOptions, cwd: string): Promise<{ raw: E2EConfig; projectRoot: string; configPath: string | undefined }> {
  if (options.rawConfig !== undefined) return { raw: options.rawConfig, projectRoot: cwd, configPath: undefined };
  const discovered = discoverConfig(cwd, options.configPath);
  if (discovered.configPath === undefined) throw missingConfigError(cwd);
  return { raw: await loadConfigModule(discovered.configPath), projectRoot: discovered.projectRoot, configPath: discovered.configPath };
}

async function exploreChange(
  changedSince: string | undefined,
  projectRoot: string,
  env: NodeJS.ProcessEnv,
  secrets: ResolvedConfig['allSecrets'],
  signal: AbortSignal | undefined,
  notice: (message: string) => void,
): Promise<ExploreChange | undefined> {
  if (changedSince === undefined) return undefined;
  const { redactFragments } = staticOutputLedger(secrets);
  const interrupt = signal ?? new AbortController().signal;
  const pullRequest = await readPullRequest(env, interrupt);
  const change = await readExploreChange({ cwd: projectRoot, changedSince, signal: interrupt, redact: redactFragments, pullRequest });
  if (change.report.files === 0) notice(`no files changed since ${changedSince}`);
  return change;
}

function validGoal(goal: string | undefined): string | undefined {
  const trimmed = goal?.trim() ?? '';
  if (trimmed === '') return undefined;
  if (trimmed.length > MAX_GOAL_CHARS) {
    throw new ConfigurationError('INVALID_CONFIG', `the goal must be at most ${MAX_GOAL_CHARS} characters, got ${trimmed.length}`);
  }
  return trimmed;
}

function redactGoal(goal: string, secrets: ResolvedConfig['allSecrets']): string {
  const redacted = staticSecretLedger(secrets).redact(goal);
  if (redacted.length > MAX_GOAL_CHARS) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `the goal must be at most ${MAX_GOAL_CHARS} characters with its secret values redacted, got ${redacted.length}`,
    );
  }
  return redacted;
}

function resolveBounded(
  value: number | undefined,
  bounds: { readonly min: number; readonly max: number; readonly default: number },
  label: string,
): number {
  if (value === undefined) return bounds.default;
  if (!Number.isSafeInteger(value) || value < bounds.min || value > bounds.max) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be an integer from ${bounds.min} through ${bounds.max}, got ${String(value)}`,
    );
  }
  return value;
}

function pickTarget(targets: readonly ResolvedTarget[], requested: string | undefined, notice: (message: string) => void): ResolvedTarget {
  const chosen = selectTargets(targets, requested === undefined ? undefined : [requested])[0];
  if (chosen === undefined) throw new Error('unreachable: a resolved config declares at least one target');
  if (requested === undefined && targets.length > 1) {
    notice(`exploring target "${chosen.name}"; pass --target to explore another`);
  }
  return chosen;
}

function credentialAccounts(credentials: ReadonlyMap<string, ResolvedCredential>): PlanAccount[] {
  const accounts = [...credentials.values()].map((credential) => ({ name: credential.name, username: credential.username }));
  const carried = Object.fromEntries(
    [...credentials.values()].map((credential) => [
      credential.name,
      { username: credential.username, password: { kind: 'secret', name: credential.password.name, purpose: 'password' } },
    ]),
  );
  const bytes = Buffer.byteLength(JSON.stringify({ credentials: carried }));
  if (bytes > MAX_CREDENTIAL_BYTES) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `explore carries every configured credential into each step: ${String(accounts.length)} account(s) serialize to ${String(bytes)} bytes, the maximum is ${String(MAX_CREDENTIAL_BYTES)}; explore with a config that declares fewer`,
    );
  }
  return accounts;
}

function exploreRegistration(
  state: ExploreState,
  start: {
    readonly accounts: readonly PlanAccount[];
    readonly session: string | undefined;
    readonly brief: ChangeBrief | undefined;
    readonly skippable: boolean;
  },
): ModuleRegistration {
  const title = state.goal;
  const { accounts, session, brief, skippable } = start;
  const context = [...(session === undefined ? [] : [signedInContext(session)]), ...(brief === undefined ? [] : [changeContext(brief.text)])];
  const body = createExploreBody({ state, stepTimeoutMs: STEP_TIMEOUT_MS, accounts, session, change: brief === undefined ? undefined : { skippable } }) as TestBody;
  const test: RegisteredTest = {
    kind: 'test',
    title,
    titlePath: [title],
    declarationIndex: 0,
    options: {
      timeout: state.budgets.timeoutMs + TIMEOUT_GRACE_MS,
      retries: 0,
      ...(context.length === 0 ? {} : { agentContext: context.join('\n\n') }),
      ...(session === undefined ? {} : { session }),
    },
    sessions: [],
    tags: [],
    fn: body,
    names: fixtureNames(body, 'the explore test'),
    fixtures: [],
    group: undefined,
    mode: 'normal',
    source: undefined,
  };
  return { tests: [test], hooks: [] };
}
