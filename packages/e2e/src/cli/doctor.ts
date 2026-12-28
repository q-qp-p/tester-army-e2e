import picocolors from 'picocolors';
import { loadAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import { AgentError, isAgentError } from '@e2e-dev/core/lib/agent/error';
import { modelLabel, type ResolvedAgentConfig, type ResolvedModel } from '@e2e-dev/core/lib/config/agent';
import { discoverConfig, loadConfigModule, missingConfigError } from '../config/load.ts';
import { type ResolvedConfig } from '../config/project.ts';
import { resolveConfig } from '../config/resolve-run.ts';
import { preloadBuiltinReportersIfNeeded } from '../report/builtin.ts';
import type { ResolvedTarget } from '../config/targets.ts';
import { selectTargets } from '../collect/select.ts';
import type { EngineDoctorCheck } from '@e2e-dev/core/lib/engine/index';
import { classifyError, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { onBun, SUPPORTED_BUN_RANGE, SUPPORTED_NODE_RANGE } from '../internal/runtime.ts';
import { budgetText, cancelledError, NEVER_ABORTS, withAbort, withinCleanupBudget } from '@e2e-dev/core/lib/internal/time';
import { GATEWAYS } from './init/gateways.ts';
import { loginOf } from '../oauth/login-model.ts';
import type { ProviderId } from '../oauth/providers.ts';
import { bounded } from '../report/format.ts';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import type { RunnerOutput } from '../run/process-output.ts';

const DOCTOR_SCHEMA_VERSION = 'doctor-1';

const ENGINE_DOCTOR_TIMEOUT_MS = 30_000;

const ENGINE_DOCTOR_TEARDOWN_MS = 15_000;

const MODEL_CALL_TIMEOUT_MS = 60_000;

const MODEL_CALL_RETRIES = 1;

const CHECK_ID = /^[a-z][a-z0-9-]*$/;

const RESERVED_IDS: ReadonlySet<string> = new Set(['node', 'config', 'engine', 'model']);

const ENGINE_STATUSES: ReadonlySet<string> = new Set<EngineDoctorCheck['status']>(['pass', 'warn', 'fail', 'skip']);

export type DoctorStatus = 'pass' | 'warn' | 'fail' | 'skip' | 'unknown';

interface DoctorModel {
  readonly provider: string;
  readonly modelId: string;
}

export interface DoctorCheck {
  readonly id: string;
  readonly status: DoctorStatus;
  readonly target?: string;
  readonly agent?: string;
  readonly code?: string;
  readonly message?: string;
  readonly path?: string;
  readonly targets?: readonly { readonly name: string; readonly platform: string; readonly engine: string }[];
  readonly model?: DoctorModel;
  readonly judge?: DoctorModel;
  readonly login?: ProviderId;
  readonly executor?: string;
}

export interface DoctorReport {
  readonly schemaVersion: typeof DOCTOR_SCHEMA_VERSION;
  readonly version: string;
  readonly ok: boolean;
  readonly checks: readonly DoctorCheck[];
}

export interface DoctorOptions {
  readonly version: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly config?: string | undefined;
  readonly targets?: readonly string[] | undefined;
  readonly headed: boolean;
  readonly checkModel: boolean;
  readonly signal: AbortSignal;
  readonly output: RunnerOutput;
  readonly notice: (targetName: string, line: string) => void;
  readonly engineTimeoutMs?: number | undefined;
}

export async function doctor(options: DoctorOptions): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [nodeCheck()];
  const loaded = await withAbort(loadConfig(options), options.signal, cancelledError).then(
    (config) => ({ config }),
    (cause: unknown) => ({ failure: failed('config', cause) }),
  );
  if ('failure' in loaded) {
    checks.push(loaded.failure);
    return doctorReport(options.version, checks);
  }
  const { config } = loaded;
  let targets: readonly ResolvedTarget[];
  try {
    targets = selectTargets(config.targets, options.targets);
  } catch (cause) {
    checks.push(failed('config', cause));
    return doctorReport(options.version, checks);
  }
  checks.push({
    id: 'config',
    status: 'pass',
    ...(config.configPath === undefined ? {} : { path: config.configPath }),
    targets: targets.map((target) => ({ name: target.name, platform: target.platform, engine: target.engine.name })),
  });
  if (!options.signal.aborted) {
    const [targetResults, modelResults] = await Promise.all([
      Promise.all(targets.map((target) => engineChecks(target, config, options))),
      modelChecks(config, options),
    ]);
    checks.push(...targetResults.flat(), ...modelResults);
  }
  return doctorReport(options.version, checks);
}

function doctorReport(version: string, checks: readonly DoctorCheck[]): DoctorReport {
  return {
    schemaVersion: DOCTOR_SCHEMA_VERSION,
    version,
    ok: checks.every((check) => check.status !== 'fail'),
    checks: checks.map((check) => (check.message === undefined ? check : { ...check, message: redactError(check.message) })),
  };
}

function failed(id: string, cause: unknown, scope: Pick<DoctorCheck, 'target'> = {}): DoctorCheck {
  return { id, status: 'fail', ...scope, ...errorOutcome(cause) };
}

function errorOutcome(cause: unknown): { readonly code: string; readonly message: string } {
  const { code, message } = classifyError(cause);
  return { code, message };
}

function nodeCheck(): DoctorCheck {
  const message = onBun ? `Bun ${process.versions['bun']} (${SUPPORTED_BUN_RANGE})` : `Node.js ${process.versions.node} (${SUPPORTED_NODE_RANGE})`;
  return { id: 'node', status: 'pass', message };
}

async function loadConfig(options: DoctorOptions): Promise<ResolvedConfig> {
  return options.output.withholdDuring(async () => {
    const discovered = discoverConfig(options.cwd, options.config);
    if (discovered.configPath === undefined) throw missingConfigError(options.cwd);
    const [raw] = await Promise.all([loadConfigModule(discovered.configPath), preloadBuiltinReportersIfNeeded()]);
    const config = resolveConfig(raw, { projectRoot: discovered.projectRoot, configPath: discovered.configPath, env: options.env, cli: {} });
    return config;
  });
}

async function engineChecks(target: ResolvedTarget, config: ResolvedConfig, options: DoctorOptions): Promise<DoctorCheck[]> {
  const engine = target.engine;
  if (engine.doctor === undefined) {
    return [{ id: 'engine', status: 'skip', target: target.name, message: `engine "${engine.name}" has no doctor checks` }];
  }
  const hook = engine.doctor.bind(engine);
  const timeoutMs = options.engineTimeoutMs ?? ENGINE_DOCTOR_TIMEOUT_MS;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const signal = AbortSignal.any([options.signal, deadline.signal]);
  const pending = Promise.resolve().then(() =>
    hook({
      projectRoot: config.projectRoot,
      headed: options.headed,
      signal,
      onEvent: (event) => options.notice(target.name, event.message),
    }),
  );
  try {
    const findings: unknown = await withAbort(pending, signal, cancelledError);
    if (!Array.isArray(findings)) throw malformedFinding(engine.name, findings);
    return findings.map((finding: unknown) => {
      if (!isEngineFinding(finding)) throw malformedFinding(engine.name, finding);
      return { id: finding.id, status: finding.status, target: target.name, ...(finding.message === undefined ? {} : { message: finding.message }) };
    });
  } catch (cause) {
    const timedOut = deadline.signal.aborted && !options.signal.aborted;
    await withinCleanupBudget(pending, { signal: NEVER_ABORTS, timeoutMs: ENGINE_DOCTOR_TEARDOWN_MS });
    const failure = timedOut
      ? new InfrastructureError('ENGINE_FAILURE', `engine "${engine.name}" did not finish its checks within ${budgetText(timeoutMs)}`)
      : cause;
    return [failed('engine', failure, { target: target.name })];
  } finally {
    clearTimeout(timer);
  }
}

function isEngineFinding(value: unknown): value is EngineDoctorCheck {
  if (typeof value !== 'object' || value === null) return false;
  const { id, status, message } = value as Record<string, unknown>;
  return (
    typeof id === 'string' &&
    CHECK_ID.test(id) &&
    !RESERVED_IDS.has(id) &&
    typeof status === 'string' &&
    ENGINE_STATUSES.has(status) &&
    (message === undefined || typeof message === 'string')
  );
}

function malformedFinding(engine: string, value: unknown): InfrastructureError {
  return new InfrastructureError('ENGINE_FAILURE', `engine "${engine}" returned a malformed doctor check: ${bounded(JSON.stringify(value) ?? String(value))}`);
}

async function modelChecks(config: ResolvedConfig, options: DoctorOptions): Promise<DoctorCheck[]> {
  const agents = [...config.agents];
  const sdk = agents.some(([, agent]) => agent.model !== undefined || agent.judge !== undefined) ? await loadAiSdk().then(() => undefined, (cause: unknown) => cause) : undefined;
  const calls = new Map<object, Map<string, Promise<unknown>>>();
  const call = (model: ResolvedModel, agent: ResolvedAgentConfig): Promise<unknown> => {
    let byOptions = calls.get(model.model);
    if (byOptions === undefined) {
      byOptions = new Map();
      calls.set(model.model, byOptions);
    }
    const key = callKey(agent);
    if (key === undefined) return callModel(model, agent, options.signal);
    let pending = byOptions.get(key);
    if (pending === undefined) {
      pending = callModel(model, agent, options.signal);
      byOptions.set(key, pending);
    }
    return pending;
  };
  if (options.signal.aborted) return [];
  return Promise.all(agents.map(([name, agent]) => modelCheck(name, agent, sdk, options.env, options.checkModel ? call : undefined)));
}

function callKey(agent: ResolvedAgentConfig): string | undefined {
  try {
    return JSON.stringify([agent.providerOptions ?? null, agent.maxInputTokens]);
  } catch {
    return undefined;
  }
}

async function modelCheck(
  name: string,
  agent: ResolvedAgentConfig,
  sdkFailure: unknown,
  env: NodeJS.ProcessEnv,
  call: ((model: ResolvedModel, agent: ResolvedAgentConfig) => Promise<unknown>) | undefined,
): Promise<DoctorCheck> {
  const executor = agent.executor === undefined ? {} : { executor: agent.executor.name };
  const { model } = agent;
  const judge = agent.judge === undefined || agent.judge.model === model?.model ? undefined : agent.judge;
  const roles = [...(model === undefined ? [] : [{ role: 'model', model }]), ...(judge === undefined ? [] : [{ role: 'judge', model: judge }])];
  if (roles.length === 0) {
    if (agent.executor !== undefined) {
      return { id: 'model', status: 'unknown', agent: name, ...executor, message: `executor "${agent.executor.name}" brings its own agent, which doctor does not check` };
    }
    return { id: 'model', status: 'skip', agent: name, message: 'no model configured: tests without agent steps run, agent steps fail' };
  }
  const logins = [...new Set(roles.flatMap((entry) => loginOf(entry.model.model) ?? []))];
  const result = (status: DoctorStatus, outcome: Pick<DoctorCheck, 'code' | 'message'>): DoctorCheck => ({
    id: 'model',
    status,
    agent: name,
    ...executor,
    ...(model === undefined ? {} : { model: doctorModel(model) }),
    ...(judge === undefined ? {} : { judge: doctorModel(judge) }),
    ...(logins.length === 1 ? { login: logins[0]! } : {}),
    ...outcome,
  });
  if (sdkFailure !== undefined) return result('fail', errorOutcome(sdkFailure));
  const credentials: string[] = [];
  for (const provider of logins) {
    const credential = await loginCredential(provider, env);
    if (!credential.ok) return result('fail', { code: 'MODEL_UNAVAILABLE', message: credential.message });
    credentials.push(credential.message);
  }
  if (call !== undefined) {
    const outcomes = await Promise.all(roles.map(async (entry) => ({ role: entry.role, failure: await call(entry.model, agent) })));
    const failures: { readonly code: string; readonly message: string }[] = [];
    for (const { role, failure } of outcomes) {
      if (failure === undefined) continue;
      const { code, message } = errorOutcome(failure);
      failures.push({ code, message: roles.length === 1 ? message : `${role}: ${message}` });
    }
    if (failures.length > 0) return result('fail', { code: failures[0]!.code, message: failures.map((failure) => failure.message).join('; ') });
    return result('pass', { message: roles.length === 1 ? 'answered' : 'both answered' });
  }
  if (roles.every((entry) => loginOf(entry.model.model) !== undefined)) {
    return result('pass', { message: credentials.join('; ') });
  }
  const unset = [...new Set(roles.flatMap((entry) => unsetGatewayKey(entry.model, env) ?? []))];
  if (unset.length > 0) {
    return result('warn', {
      message: `${unset.join('; ')}: agent steps that call the model fail with MODEL_UNAVAILABLE, unless the model signs in another way; --check-model calls it`,
    });
  }
  return result('unknown', { message: 'the model reads its own credential; --check-model calls it' });
}

function unsetGatewayKey(model: ResolvedModel, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const gateway = GATEWAYS.find((preset) => preset.provider === model.provider);
  if (gateway?.keys === undefined) return undefined;
  const found = gateway.keys.some((name) => (gateway.sendsEmptyKey === true ? env[name] !== undefined : Boolean(env[name])));
  return found ? undefined : `${gateway.keys[0]!} is not set`;
}

function doctorModel(model: ResolvedModel): DoctorModel {
  return { provider: redactError(model.provider), modelId: redactError(model.id) };
}

async function loginCredential(provider: ProviderId, env: NodeJS.ProcessEnv): Promise<{ readonly ok: boolean; readonly message: string }> {
  const { apiKeyFor, getProvider, loginHint } = await import('../oauth/providers.ts');
  const variable = getProvider(provider).apiKeyEnv;
  if (variable !== undefined && apiKeyFor(provider, env) !== undefined) return { ok: true, message: `${variable} is set` };
  try {
    const { defaultCredentialStore } = await import('../oauth/store.ts');
    if ((await defaultCredentialStore(env).get(provider)) !== undefined) return { ok: true, message: `the stored ${provider} login is present` };
    return { ok: false, message: `no stored ${provider} login: ${loginHint(provider)}` };
  } catch (cause) {
    return {
      ok: false,
      message: `the ${provider} login could not be read: ${cause instanceof Error ? cause.message : String(cause)}; repair or remove the credentials file, then ${loginHint(provider)}`,
    };
  }
}

async function callModel(model: ResolvedModel, agent: ResolvedAgentConfig, signal: AbortSignal): Promise<unknown> {
  const { createModelAdapter } = await import('@e2e-dev/core/lib/agent/model/sdk');
  try {
    await createModelAdapter(model).generate({
      system: 'You are checking that this model is reachable.',
      prompt: 'Reply with the JSON object {"ok": true} and nothing else.',
      schemaName: 'doctor',
      schema: undefined,
      validate: (value) => ({ ok: true, value }),
      maxOutputTokens: 1024,
      maxInputTokens: agent.maxInputTokens,
      providerOptions: agent.providerOptions,
      signal,
      timeoutMs: MODEL_CALL_TIMEOUT_MS,
      maxRetries: MODEL_CALL_RETRIES,
    });
    return undefined;
  } catch (cause) {
    if (isAgentError(cause) && cause.code === 'MODEL_REFUSED') return undefined;
    if (isAgentError(cause) && cause.code === 'STEP_TIMEOUT') {
      return new AgentError('MODEL_PROVIDER_FAILED', `the model did not answer within ${budgetText(MODEL_CALL_TIMEOUT_MS)}`, { cause });
    }
    return cause;
  }
}

const MARKS: Readonly<Record<DoctorStatus, string>> = {
  pass: picocolors.green('✓'),
  warn: picocolors.yellow('!'),
  fail: picocolors.red('✗'),
  skip: picocolors.dim('-'),
  unknown: picocolors.dim('?'),
};

export function formatDoctorReport(report: DoctorReport): string {
  const width = Math.max(...report.checks.map((check) => check.id.length));
  const lines = report.checks.map((check) => `${MARKS[check.status]} ${check.id.padEnd(width)}  ${bounded(describe(check).replaceAll(/\s+/g, ' ').trim())}`);
  const failures = report.checks.filter((check) => check.status === 'fail').length;
  const warnings = report.checks.filter((check) => check.status === 'warn').length;
  const started = `e2e run can start here${warnings === 0 ? '' : `, with ${String(warnings)} ${warnings === 1 ? 'warning' : 'warnings'}`}`;
  const verdict =
    failures === 0
      ? picocolors.green(started)
      : picocolors.red(`${String(failures)} ${failures === 1 ? 'check' : 'checks'} failed - fix the ✗ items above and re-run e2e doctor`);
  return `${lines.join('\n')}\n\n${verdict}\n`;
}

function describe(check: DoctorCheck): string {
  const name = check.target ?? check.agent;
  const scope = name === undefined ? '' : `[${name}] `;
  const parts: string[] = [];
  if (check.path !== undefined) parts.push(check.path);
  if (check.targets !== undefined) parts.push(`targets: ${check.targets.map((target) => `${target.name} (${target.engine})`).join(', ')}`);
  if (check.model !== undefined) parts.push(modelLabel({ provider: check.model.provider, id: check.model.modelId }));
  if (check.judge !== undefined) parts.push(`judge ${modelLabel({ provider: check.judge.provider, id: check.judge.modelId })}`);
  if (check.executor !== undefined && (check.model !== undefined || check.judge !== undefined)) parts.push(`executor ${check.executor}`);
  if (check.message !== undefined) parts.push(check.code === undefined ? check.message : `${check.code}: ${check.message}`);
  return `${scope}${parts.join(' · ')}`;
}
