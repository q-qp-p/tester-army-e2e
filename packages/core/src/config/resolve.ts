import os from 'node:os';
import path from 'node:path';
import { envValue } from '../internal/env.ts';
import { ConfigurationError } from '../internal/errors.ts';
import { didYouMean } from '../internal/suggest.ts';
import { isStepExecutor } from '../agent/executor.ts';
import { isRecord } from '../internal/objects.ts';
import { describeValue } from './validate.ts';
import type { CacheMode, SecretProvider, SecretPurpose, CacheStore, AgentsConfig, CacheConfig, CredentialConfig, SecretsConfig } from '../types.ts';
import { resolveAgentConfig, type ResolvedAgentConfig, type ResolvedLimits } from './agent.ts';
import { TARGET_NAME_PATTERN } from './targets.ts';
import { credentialSecretName, envName, isSecretValue, secretValueProblem } from './secrets.ts';

export { isCiMode } from './ci.ts';
export type { ResolvedAgentConfig, ResolvedLimits } from './agent.ts';
export type { ResolvedTarget } from './targets.ts';

/** A named account. */
export interface ResolvedCredential {
  readonly name: string;
  readonly username: string;
  /** The account's password, the secret named `<name>.password`. */
  readonly password: ResolvedSecret;
}

/** One value the model never sees, from `config.secrets` or a credential's password. */
export interface ResolvedSecret {
  readonly name: string;
  readonly purpose: SecretPurpose;
  /** A static value, or a provider resolved fresh on every authorized fill. */
  readonly value: string | SecretProvider;
}

export interface ResolvedConfig {
  readonly projectRoot: string;
  readonly ci: boolean;
  readonly timeout: number;
  readonly launchTimeout: number;
  readonly actionTimeout: number;
  readonly assertionTimeout: number;
  readonly cleanupTimeout: number;
  readonly agentNames: readonly string[];
  /** The first of `agentNames`: the run's agent where exactly one is wanted (`e2e explore`). */
  readonly agent: ResolvedAgentConfig;
  /** Every configured agent, `default` included, by name. */
  readonly agents: ReadonlyMap<string, ResolvedAgentConfig>;
  readonly cache: ResolvedCacheConfig;
  readonly limits: ResolvedLimits;
  readonly credentials: ReadonlyMap<string, ResolvedCredential>;
  /** The `config.secrets` entries by name: what `secrets.get()` takes. */
  readonly secrets: ReadonlyMap<string, ResolvedSecret>;
  /**
   * Every secret the run holds, by name: the `config.secrets` entries and
   * every credential's password. What fills, the ledger, and redaction read.
   */
  readonly allSecrets: ReadonlyMap<string, ResolvedSecret>;
}

/**
 * The resolved replay cache posture. Like executors and model instances, a
 * custom store never crosses a process boundary: workers re-resolve the
 * config module and construct their own.
 */
export interface ResolvedCacheConfig {
  readonly mode: CacheMode;
  /** Custom entry store; undefined selects the file store at `dir`. */
  readonly store: CacheStore | undefined;
  /** Absolute file store directory. */
  readonly dir: string;
  /**
   * An `act` step the cache does not replay whole fails (`REPLAY_STALE`,
   * `REPLAY_MISSING`) instead of handing off: false, or which knobs turned
   * that on, since a re-recording has to turn each of them off.
   */
  readonly strict: false | CacheStrictSource;
}

/** What turned `cache.strict` on for the run: the config key, the `--strict-cache` flag, or both. */
export interface CacheStrictSource {
  readonly config: boolean;
  readonly flag: boolean;
}

const CACHE_KEYS = new Set(['mode', 'store', 'dir', 'strict']);
const CACHE_MODES = new Set(['off', 'read-only', 'read-write']);

export function withProjectSecrets<Config extends SecretConfig>(raw: Config, env: NodeJS.ProcessEnv): Omit<Config, 'secrets'> & SecretConfig {
  if (raw?.secrets === undefined) return raw;
  const secrets = Object.fromEntries(Object.entries(raw.secrets ?? {}).map(([name, value]) => [name, env[envName('E2E_SECRET', name)] ?? value]));
  return { ...raw, secrets };
}

export function resolveCacheConfig(
  value: CacheMode | CacheConfig | undefined,
  ci: boolean,
  projectRoot: string,
  cli: { cache?: CacheMode; cacheStrict?: boolean; cacheDir?: string },
  env: NodeJS.ProcessEnv,
): { readonly cache: ResolvedCacheConfig; readonly source: CacheDirSource } {
  let mode: CacheMode = 'read-write';
  let explicit = false;
  let store: CacheStore | undefined;
  let dir: string | undefined;
  let strict = false;
  if (typeof value === 'string') {
    mode = value;
    explicit = true;
  } else if (value !== undefined) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        "cache must be 'off', 'read-only', 'read-write', or an options object",
      );
    }
    for (const key of Object.keys(value)) {
      if (!CACHE_KEYS.has(key)) {
        throw new ConfigurationError(
          'INVALID_CONFIG',
          `unknown cache config key "${key}"${didYouMean(key, [...CACHE_KEYS])}`,
        );
      }
    }
    mode = value.mode ?? 'read-write';
    explicit = value.mode !== undefined;
    store = value.store;
    if (store !== undefined && !isCacheStore(store)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        'cache.store must implement CacheStore: { writable, read(keyHash), write(keyHash, payload) }',
      );
    }
    if (value.dir !== undefined) {
      if (typeof value.dir !== 'string' || value.dir.trim() === '') {
        throw new ConfigurationError('INVALID_CONFIG', 'cache.dir must be a non-empty path');
      }
      dir = value.dir;
    }
    if (value.strict !== undefined) {
      if (typeof value.strict !== 'boolean') {
        throw new ConfigurationError('INVALID_CONFIG', `cache.strict must be a boolean, got ${JSON.stringify(value.strict)}`);
      }
      strict = value.strict;
    }
  }
  if (!CACHE_MODES.has(mode)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `cache mode must be 'off', 'read-only', or 'read-write', got ${JSON.stringify(mode)}`,
    );
  }
  if (cli.cache !== undefined) mode = cli.cache;
  if (ci && mode === 'read-write' && !explicit && store === undefined) mode = 'read-only';
  const cliStrict = cli.cacheStrict === true;
  if (mode === 'off' && (cliStrict || (strict && cli.cache === undefined))) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${cliStrict ? '--strict-cache' : 'cache.strict'} replays recordings, so it needs the replay cache: ${cli.cache === 'off' ? 'drop --no-cache' : "cache mode is 'off'"}`,
    );
  }
  const cacheDir = resolveCacheDir(projectRoot, dir, store, cli.cacheDir, env);
  return {
    cache: { mode, store, dir: cacheDir.dir, strict: strict || cliStrict ? { config: strict, flag: cliStrict } : false },
    source: cacheDir.source,
  };
}

export type CacheDirSource = 'cache.dir' | '--cache-dir' | 'E2E_CACHE_DIR';

function resolveCacheDir(
  projectRoot: string,
  configured: string | undefined,
  store: CacheStore | undefined,
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
): { readonly dir: string; readonly source: CacheDirSource } {
  if (flag !== undefined) {
    if (flag.trim() === '') throw new ConfigurationError('INVALID_CONFIG', '--cache-dir must be a non-empty path');
    if (store !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', '--cache-dir names a file store directory, but cache.store replaces the file store; drop one');
    }
    return { dir: path.resolve(projectRoot, expandHome(flag)), source: '--cache-dir' };
  }
  const variable = envValue(env, 'E2E_CACHE_DIR');
  if (variable !== undefined && store === undefined) {
    return { dir: path.resolve(projectRoot, expandHome(variable)), source: 'E2E_CACHE_DIR' };
  }
  return { dir: path.resolve(projectRoot, configured ?? path.join('.e2e', 'cache')), source: 'cache.dir' };
}

function expandHome(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith(`~${path.sep}`)) return path.join(os.homedir(), value.slice(2));
  return value;
}

function isCacheStore(value: unknown): value is CacheStore {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['writable'] === 'boolean' &&
    typeof candidate['read'] === 'function' &&
    typeof candidate['write'] === 'function'
  );
}

interface SecretConfig {
  credentials?: Readonly<Record<string, CredentialConfig | undefined>>;
  secrets?: SecretsConfig;
}
type ResolvedSecrets = Pick<ResolvedConfig, 'credentials' | 'secrets' | 'allSecrets'>;

export function resolveSecrets(raw: SecretConfig, env: NodeJS.ProcessEnv): ResolvedSecrets {
  const { values, missing, invalid } = collectSecrets(raw, env);
  const problem = missing[0] ?? invalid;
  if (problem !== undefined) throw problem.cause;
  return values;
}

export function resolveAvailableSecrets(raw: SecretConfig, env: NodeJS.ProcessEnv): ResolvedSecrets['allSecrets'] {
  const { values, invalid } = collectSecrets(withProjectSecrets(raw, env), env);
  if (invalid !== undefined) throw invalid.cause;
  return values.allSecrets;
}

function collectSecrets(raw: SecretConfig, env: NodeJS.ProcessEnv) {
  const credentials = new Map<string, ResolvedCredential>();
  const secrets = new Map<string, ResolvedSecret>();
  const allSecrets = new Map<string, ResolvedSecret>();
  const values = { credentials, secrets, allSecrets };
  const missing: { name: string; cause: ConfigurationError }[] = [];
  const credentialOwners = new Map<string, string>();
  try {
    checkEnvNameCollisions('E2E_USER', 'credentials', Object.keys(raw.credentials ?? {}));
    checkEnvNameCollisions('E2E_SECRET', 'secrets', Object.keys(raw.secrets ?? {}));
    for (const [name, credential] of Object.entries(raw.credentials ?? {})) {
      if (credential !== undefined) {
        checkCredentialShape(name, credential);
      }

      const passwordName = credentialSecretName(name);
      credentialOwners.set(passwordName, name);
      const prefix = envName('E2E_USER', name);
      const username = env[`${prefix}_USERNAME`] ?? credential?.username;
      if (typeof username !== 'string') {
        missing.push({
          name,
          cause: new ConfigurationError('INVALID_CONFIG', `credential "${name}" has no username; set username or ${prefix}_USERNAME`),
        });
      }
      const password = env[`${prefix}_PASSWORD`] ?? credential?.password;
      if (isSecretValue(password)) {
        const secret: ResolvedSecret = { name: passwordName, purpose: 'password', value: password };
        allSecrets.set(secret.name, secret);
        if (typeof username === 'string') credentials.set(name, { name, username, password: secret });
      } else {
        const cause = new ConfigurationError('INVALID_CONFIG', `credential "${name}" password ${secretValueProblem(password)}`);
        if (password !== undefined) throw cause;
        missing.push({ name: passwordName, cause });
      }
    }
    for (const [name, value] of Object.entries(raw.secrets ?? {})) {
      const owner = credentialOwners.get(name);
      if (owner !== undefined) {
        throw new ConfigurationError(
          'INVALID_CONFIG',
          `secret "${name}" has the name of credential "${owner}"'s password handle; rename the secret`,
        );
      }
      if (isSecretValue(value)) {
        const secret: ResolvedSecret = { name, purpose: 'generic-secret', value };
        secrets.set(name, secret);
        allSecrets.set(name, secret);
      } else {
        const cause = new ConfigurationError('INVALID_CONFIG', `secret "${name}" ${secretValueProblem(value)}`);
        if (value !== undefined) throw cause;
        missing.push({ name, cause });
      }
    }
    return { values, missing, invalid: undefined };
  } catch (cause) {
    return { values, missing, invalid: { cause } };
  }
}

const CREDENTIAL_KEYS = new Set(['username', 'password']);

function checkCredentialShape(name: string, credential: unknown): void {
  if (!isRecord(credential)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `credential "${name}" must be an object of { username, password }, got ${describeValue(credential)}`,
    );
  }
  for (const key of Object.keys(credential)) {
    if (!CREDENTIAL_KEYS.has(key)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `unknown key "${key}" in credential "${name}"; a credential has username and password${didYouMean(key, [...CREDENTIAL_KEYS])}`,
      );
    }
  }
  const username = credential['username'];
  if (username !== undefined && typeof username !== 'string') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `credential "${name}" username must be a string, got ${describeValue(username)}; only password may be a provider function`,
    );
  }
}

function checkEnvNameCollisions(prefix: 'E2E_USER' | 'E2E_SECRET', namespace: string, names: readonly string[]): void {
  const byEnvName = new Map<string, string[]>();
  for (const name of names) {
    const variable = envName(prefix, name);
    byEnvName.set(variable, [...(byEnvName.get(variable) ?? []), name]);
  }
  for (const [variable, group] of byEnvName) {
    if (group.length < 2) continue;
    const quoted = group.map((name) => `"${name}"`);
    const entries = `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)!}`;
    const variables = prefix === 'E2E_USER'
      ? `the override variables ${variable}_USERNAME and ${variable}_PASSWORD`
      : `the override variable ${variable}`;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${namespace} ${entries} share ${variables}, so one value set there would replace all of them; rename all but one`,
    );
  }
}

const DEFAULT_AGENT_NAME = 'default';
const AGENT_NAME_PATTERN = TARGET_NAME_PATTERN;

export function resolveAgents(
  raw: AgentsConfig | undefined,
  selected: readonly string[] | undefined,
): { agents: ReadonlyMap<string, ResolvedAgentConfig>; agentNames: readonly string[]; agent: ResolvedAgentConfig } {
  if (raw !== undefined && (!isRecord(raw) || isStepExecutor(raw))) {
    const extra = Array.isArray(raw) ? ', not an array' : '';
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `agents must be an object of agents by name${extra}: agents: { default: { model } }`,
    );
  }
  const agents = new Map<string, ResolvedAgentConfig>();
  for (const [name, value] of Object.entries(raw ?? {})) {
    if (value === undefined) {
      continue;
    }

    if (!AGENT_NAME_PATTERN.test(name)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `invalid agent name ${JSON.stringify(name)}: names are ASCII letters, numbers, "_", "-", or ".", and cannot be only dots`,
      );
    }
    agents.set(name, resolveAgentConfig(value, `agents.${name}`));
  }
  if (!agents.has(DEFAULT_AGENT_NAME)) {
    agents.set(DEFAULT_AGENT_NAME, resolveAgentConfig(undefined));
  }
  const agentNames = selected === undefined || selected.length === 0 ? [DEFAULT_AGENT_NAME] : [...new Set(selected)];
  for (const name of agentNames) {
    if (agents.has(name)) continue;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `unknown agent "${name}"; configured: ${[...agents.keys()].join(', ')}${didYouMean(name, [...agents.keys()])}`,
    );
  }
  return { agents, agentNames, agent: agents.get(agentNames[0]!)! };
}
