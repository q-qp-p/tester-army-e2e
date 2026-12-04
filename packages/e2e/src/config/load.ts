/** Config discovery and ESM/TypeScript loading. */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { ConfigurationError, InfrastructureError, isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { onBun } from '../internal/runtime.ts';
import { withConfigSecretReferences } from '@e2e-dev/core/lib/secrets';
import type { E2EConfig } from '../run-types.ts';
import { explainModuleError } from './diagnose.ts';
import { importFreshModule, nextFreshLoadSequence, registerLoader } from './esm-hooks.ts';
import { CONFIG_NAMES, JS_CONFIG_NAMES, TS_CONFIG_NAMES } from './names.ts';

/** Spellings a config author might reach for that the loader does not read. */
const CONFIG_LOOKALIKES = [
  'e2e.config.cjs',
  'e2e.config.cts',
  'e2e.config.json',
  'e2e.config.mts.ts',
  'e2e.ts',
  'e2e.json',
  'e2e-config.ts',
  'e2e.conf.ts',
] as const;

export interface DiscoveredConfig {
  readonly configPath: string | undefined;
  readonly projectRoot: string;
}

/**
 * Discovers the config file. With `--config` the explicit path wins. Otherwise
 * the search starts at cwd and inspects each parent, stopping after the
 * repository root. The selected file's directory is the project root.
 */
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

/**
 * The failure for an explicit config path with no file behind it. A relative
 * path names the `cwd` it resolved against (the process's working directory
 * for the CLI and MCP server), which may not be the one the caller meant.
 */
function explicitConfigNotFound(cwd: string, explicitPath: string, absolute: string): ConfigurationError {
  if (path.isAbsolute(explicitPath)) return new ConfigurationError('CONFIG_NOT_FOUND', `config file not found: ${absolute}`);
  const base = path.resolve(cwd);
  return new ConfigurationError(
    'CONFIG_NOT_FOUND',
    `config file not found: ${absolute} (${explicitPath} resolved against the working directory ${base}); pass an absolute path, or a path relative to that directory`,
  );
}

/**
 * The failure for a run that found no config file: where the search looked,
 * a lookalike in the working directory when one exists, and otherwise the
 * command that creates a config. Thrown when a config file is discovered,
 * never for a supplied config value. `alternative` is what the caller can do
 * instead of creating one: the CLI's flag by default.
 */
export function missingConfigError(cwd: string, alternative = 'pass --config <path>'): ConfigurationError {
  const root = path.resolve(cwd);
  const lookalike = CONFIG_LOOKALIKES.find((name) => existsSync(path.join(root, name)));
  const names = `${CONFIG_NAMES.slice(0, -1).join(', ')}, or ${CONFIG_NAMES.at(-1)}`;
  const searched = `no ${names} found in ${root} or its parent directories`;
  const remedy =
    lookalike === undefined
      ? `run e2e init to create one, or ${alternative}`
      : `found ${lookalike}, but only ${names} is loaded: rename it and keep it an ES module`;
  return new ConfigurationError('CONFIG_NOT_FOUND', `${searched}; ${remedy}`);
}

export interface ConfigLoadOptions {
  /**
   * Evaluates every project file the config reaches by path or `#` import
   * afresh too, not only the config file; packages stay shared. For a host
   * that holds several instances of one config at once, each with its own
   * engines, and sees an edited base config on the next load. Opt-in: in a
   * run, a test file that imports a file the config imports gets the same
   * instance, and a fresh graph would split them. Every graph keeps its
   * own copy of the project's modules for the life of the process, so it
   * is for loads a person or an agent asks for. A string names the graph:
   * modules loaded under one name share their copies, which is how a
   * `--watch` run pays one copy of the project per rerun, not one per file.
   */
  readonly graph?: boolean | string | undefined;
}

/**
 * Imports a TypeScript or JavaScript module through e2e's loader. Every call
 * evaluates the module file afresh: the query carries the caller's key (what
 * the instance is for) plus a process-unique sequence, so a realm never
 * receives another realm's instance of it and a second `run()` in one
 * process sees the file as it is now. The files it imports keep one instance
 * per process, unless `graph` names a fresh graph to load them in, shared
 * by every module loaded under that name, or the file registers tests or
 * hooks itself, which the loader then evaluates with each load too
 * (`esm-hooks.ts`, "Registrars"). Bun ignores the query, so there
 * `bun-loader.ts` takes the module out of Bun's registry instead.
 */
export function loadModule(absolutePath: string, cacheKey: string, graph?: string): FreshLoad {
  return importFresh(absolutePath, cacheKey, graph ?? false);
}

/** A fresh load: the module it evaluates, and the key `runInLoad` (`esm-hooks.ts`) knows it by; Bun keys no loads. */
export interface FreshLoad {
  readonly key: string | undefined;
  readonly module: Promise<unknown>;
}

/** How many fresh imports this copy of e2e made on Bun, where no loader counts them for every copy. */
let bunImports = 0;

function importFresh(absolutePath: string, cacheKey: string, graph: boolean | string): FreshLoad {
  registerLoader();
  // An older copy of e2e in the process keys its own loads `<cacheKey>-<n>`, and its cache keys can
  // start with a target's name, so it can write any key that ends in a number; this copy's never do.
  const key = onBun ? `${cacheKey}-${++bunImports}` : `${cacheKey}-${nextFreshLoadSequence()}-fresh`;
  const graphName = graph === true ? key : graph === false ? undefined : graph;
  if (onBun) return { key: undefined, module: import('./bun-loader.ts').then((loader) => loader.importFreshOnBun(absolutePath, graphName)) };
  return { key, module: importFreshModule(absolutePath, key, graphName) };
}

/** Every listener `onConfigLoaded` registered, told each config this process loads. */
const loadedListeners = new Set<(config: E2EConfig, configPath: string) => void>();

/**
 * Tells `listener` the raw export and path of every config this process
 * loads from now on, whichever command loads it: the CLI turns telemetry off this way
 * for a config that says `telemetry: false`. Returns the unsubscribe.
 */
export function onConfigLoaded(listener: (config: E2EConfig, configPath: string) => void): () => void {
  loadedListeners.add(listener);
  return () => void loadedListeners.delete(listener);
}

/** Loads and returns the raw default export of a config module. */
export async function loadConfigModule(configPath: string, options: ConfigLoadOptions = {}): Promise<E2EConfig> {
  // Outside the try: an unsupported Node.js is that, not a config that failed to load.
  registerLoader();
  let moduleValue: unknown;
  try {
    moduleValue = await withConfigSecretReferences(() => importFresh(configPath, 'module', options.graph ?? false).module);
  } catch (cause) {
    // A factory the config calls (web(), mobile()) or
    // `secrets.get()` refusing its options at evaluation is a config error
    // with its own code; only a failed import is a load failure.
    // So is the loader's own failure (oxc's native binding missing): the project's config is not at fault.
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
  for (const listener of loadedListeners) listener(config, configPath);
  return config;
}
