import { existsSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { ConfigurationError, InfrastructureError, isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { onBun } from '../internal/runtime.ts';
import { shellArgument } from '../internal/shell.ts';
import { registerProviderKeys } from '@e2e-dev/core/lib/run/secrecy';
import { withConfigSecretReferences } from '@e2e-dev/core/lib/secrets';
import type { E2EConfig } from '../run-types.ts';
import { recordConfigSource } from './config-identity.ts';
import { explainModuleError } from './diagnose.ts';
import { importFreshConfigModule, importFreshModule, nextFreshLoadSequence, registerLoader } from './esm-hooks.ts';
import { notifyConfigLoaded } from './loaded-listeners.ts';
import { CONFIG_NAMES, JS_CONFIG_NAMES, TS_CONFIG_NAMES } from './names.ts';

const CONFIG_LOOKALIKES = [
  'e2e.config.cjs',
  'e2e.config.cts',
  'e2e.config.json',
  'e2e.config.yaml',
  'e2e.config.yml',
  'e2e.config.tsx',
  'e2e.config.jsx',
  'e2e.config.mts.ts',
  'e2e.config.js.ts',
  'e2e.ts',
  'e2e.json',
  'e2e-config.ts',
  'e2e.conf.ts',
] as const;

const DATA_CONFIG_LOOKALIKE = /\.(?:json|ya?ml)$/iu;
const SKIPPED_CHILD_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage']);
const MONOREPO_PARENTS = new Set(['apps', 'packages']);

export interface DiscoveredConfig {
  readonly configPath: string | undefined;
  readonly projectRoot: string;
}

export function discoverConfig(cwd: string, explicitPath?: string): DiscoveredConfig {
  if (explicitPath !== undefined) {
    const absolute = path.resolve(cwd, explicitPath);
    if (!existsSync(absolute)) throw explicitConfigNotFound(cwd, explicitPath, absolute);
    return { configPath: absolute, projectRoot: path.dirname(absolute) };
  }
  let dir = path.resolve(cwd);
  for (;;) {
    const typescript = TS_CONFIG_NAMES.filter((name) => existsSync(path.join(dir, name)));
    const present = typescript.length > 0 ? typescript : JS_CONFIG_NAMES.filter((name) => existsSync(path.join(dir, name)));
    if (present.length > 1) {
      throw new ConfigurationError(
        'CONFIG_AMBIGUOUS',
        `found both ${present.join(' and ')} in ${dir}`,
      );
    }
    const name = present[0];
    if (name !== undefined) {
      return { configPath: path.join(dir, name), projectRoot: dir };
    }
    const isRepoRoot = existsSync(path.join(dir, '.git'));
    const parent = path.dirname(dir);
    if (isRepoRoot || parent === dir) break;
    dir = parent;
  }
  return { configPath: undefined, projectRoot: path.resolve(cwd) };
}

function explicitConfigNotFound(cwd: string, explicitPath: string, absolute: string): ConfigurationError {
  if (path.isAbsolute(explicitPath)) return new ConfigurationError('CONFIG_NOT_FOUND', `config file not found: ${absolute}`);
  const base = path.resolve(cwd);
  return new ConfigurationError(
    'CONFIG_NOT_FOUND',
    `config file not found: ${absolute} (${explicitPath} resolved against the working directory ${base}); pass an absolute path, or a path relative to that directory`,
  );
}

function findChildConfig(root: string): string | undefined {
  const configIn = (dir: string): string | undefined => CONFIG_NAMES.find((name) => existsSync(path.join(dir, name)));
  const childDirs = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_CHILD_DIRS.has(entry.name))
        .map((entry) => entry.name)
        .toSorted();
    } catch {
      return [];
    }
  };
  for (const child of childDirs(root)) {
    const found = configIn(path.join(root, child));
    if (found !== undefined) return `${child}/${found}`;
  }
  for (const parent of childDirs(root)) {
    if (!MONOREPO_PARENTS.has(parent)) continue;
    for (const child of childDirs(path.join(root, parent))) {
      const found = configIn(path.join(root, parent, child));
      if (found !== undefined) return `${parent}/${child}/${found}`;
    }
  }
  return undefined;
}

export function missingConfigError(
  cwd: string,
  alternative = 'pass --config <path>',
  nestedHint?: (file: string) => string,
): ConfigurationError {
  const root = path.resolve(cwd);
  const lookalike = CONFIG_LOOKALIKES.find((name) => existsSync(path.join(root, name)));
  const names = `${CONFIG_NAMES.slice(0, -1).join(', ')}, or ${CONFIG_NAMES.at(-1)}`;
  const searched = `no ${names} found in ${root} or its parent directories`;
  if (lookalike !== undefined) {
    const remedy = DATA_CONFIG_LOOKALIKE.test(lookalike)
      ? `found ${lookalike}, but only ${names} is loaded: replace it with e2e.config.ts exporting \`export default { targets: [...] }\``
      : `found ${lookalike}, but only ${names} is loaded: rename it and keep it an ES module`;
    return new ConfigurationError('CONFIG_NOT_FOUND', `${searched}; ${remedy}`);
  }
  const nested = findChildConfig(root);
  if (nested !== undefined) {
    const how =
      nestedHint?.(nested) ??
      `run from ${shellArgument(path.posix.dirname(nested))}, or pass --config ${shellArgument(nested)}`;
    return new ConfigurationError('CONFIG_NOT_FOUND', `${searched}; found ${nested}: ${how}`);
  }
  return new ConfigurationError('CONFIG_NOT_FOUND', `${searched}; run e2e init to create one, or ${alternative}`);
}

export interface ConfigLoadOptions {
  readonly graph?: string | undefined;
}

export interface FreshLoad {
  readonly key: string | undefined;
  readonly module: Promise<unknown>;
}

export function loadModule(absolutePath: string, cacheKey: string, graph?: string): FreshLoad {
  registerLoader();
  if (onBun) return { key: undefined, module: import('./bun-loader.ts').then((loader) => loader.importFreshOnBun(absolutePath, graph)) };
  const key = `${cacheKey}-${nextFreshLoadSequence()}`;
  return { key, module: importFreshModule(absolutePath, key, graph) };
}

export { onConfigLoaded } from './loaded-listeners.ts';

export async function loadConfigModule(configPath: string, options: ConfigLoadOptions = {}): Promise<E2EConfig> {
  registerLoader();
  let moduleValue: unknown;
  let commitConfig: (() => void) | undefined;
  try {
    moduleValue = await withConfigSecretReferences(() => {
      if (onBun) return import('./bun-loader.ts').then((loader) => loader.importFreshOnBun(configPath, options.graph));
      const key = `module-${nextFreshLoadSequence()}-fresh`;
      const loaded = importFreshConfigModule(configPath, key, options.graph);
      commitConfig = loaded.commit;
      return loaded.module;
    });
  } catch (cause) {
    if (cause instanceof ConfigurationError || cause instanceof InfrastructureError) throw cause;
    if (isE2EError(cause) && cause.category === 'configuration') {
      throw new ConfigurationError(cause.code, cause.message, { cause });
    }
    if (isE2EError(cause) && cause.category === 'infrastructure') {
      throw new InfrastructureError(cause.code, cause.message, { cause });
    }
    throw new ConfigurationError(
      'CONFIG_LOAD_FAILED',
      `failed to load config ${configPath}: ${explainModuleError(cause, configPath)}`,
      { cause },
    );
  } finally {
    registerProviderKeys(process.env);
  }
  const defaultExport = (moduleValue as { default?: unknown }).default;
  if (typeof defaultExport !== 'object' || defaultExport === null) {
    const found =
      defaultExport === undefined
        ? 'has no default export'
        : `default-exports ${typeof defaultExport === 'function' ? 'a function' : `a ${typeof defaultExport}`}`;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `config ${configPath} ${found}; write export default { targets: [...] }${/\.m?js$/u.test(configPath) ? '' : ' satisfies E2EConfig'}`,
    );
  }
  const config = defaultExport as E2EConfig;
  commitConfig?.();
  try {
    recordConfigSource(config, realpathSync(configPath));
  } catch {
    recordConfigSource(config, path.resolve(configPath));
  }
  notifyConfigLoaded(config, configPath);
  return config;
}
