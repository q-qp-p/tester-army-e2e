import { engineProblem } from '@e2e-dev/core/lib/engine/results';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { isRecord, obj } from '@e2e-dev/core/lib/internal/objects';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { didYouMean } from '@e2e-dev/core/lib/internal/suggest';
import { describeValue } from '@e2e-dev/core/lib/config/validate';
import { resolveTargetIdentity, targetName, TARGET_NAME_PATTERN, type ResolvedTarget as AutomationTarget } from '@e2e-dev/core/lib/config/targets';
import type { ResolvedRecording } from '../run/recording-modes.ts';
import type { Target } from '../types/project.ts';

export interface ResolvedTarget extends AutomationTarget {
  readonly index: number;
  /** Direct dependencies, with the engine's service first, then the target's explicit needs. */
  readonly needs: readonly string[];
  /** Which attempts on the target record a trace: `--trace`, else the target's `trace`, else the config's, else `on` (`on-first-retry` in CI). A test's own `trace` wins over it. */
  readonly trace: ResolvedRecording;
  /** Which attempts on the target record a video: `--video`, else the target's `video`, else the config's, else `off`. A test's own `video` wins over it. */
  readonly video: ResolvedRecording;
  /** Whether tests in one file run in parallel on this target: `--fully-parallel`, else the target's, else the config's, else `false`. */
  readonly fullyParallel: boolean;
  /** Whether a test on the target fails when the app threw an error nothing caught: the target's `failOnAppError`, else the config's, else false. A test's own wins over it. */
  readonly failOnAppError: boolean;
  /** The test file globs the target runs: its own `tests`, else the config's. */
  readonly tests: readonly string[];
  /** The target's `grep` patterns, a test's title path matching any of them; undefined when it sets none. */
  readonly grep: readonly RegExp[] | undefined;
  /** The target's `grepInvert` patterns, a test's title path matching none of them; undefined when it sets none. */
  readonly grepInvert: readonly RegExp[] | undefined;
}

export const TARGET_KEYS: ReadonlySet<string> = new Set(['name', 'engine', 'appIdentity', 'environment', 'needs', 'trace', 'video', 'fullyParallel', 'failOnAppError', 'tests', 'grep', 'grepInvert']);

const SERVICES_INSTEAD =
  "Define const frontend = server({ executable, args, host, port, autoStart: false }), with server imported from e2e, and add services: { frontend } to the config. Then open it with web({ app: { service: 'frontend' } }) or add needs: { frontend } to the target";

const REMOVED_TARGET_KEYS: ReadonlyMap<string, string> = new Map([
  ['platform', 'A target gets its platform from the engine, so delete platform here or declare it on the engine'],
  [
    'app',
    "The engine factory takes the app under test: web({ app: { url } }), mobile({ platform, app: { bundleId } }), desktop({ app: { bundleId } }). Move app.identity to appIdentity and app.environment to environment on the target itself, and app.command into services as a server() with autoStart: false, opened by name with web({ app: { service: 'frontend' } }) or added to the needs object of the target. If app.command is set and app.url has a path, keep app.url and use needs",
  ],
  ['command', SERVICES_INSTEAD],
  ['readyUrl', `${SERVICES_INSTEAD}; server() polls its own URL at its readyPath`],
]);

function unknownTargetKey(where: string, key: string): ConfigurationError {
  const removed = REMOVED_TARGET_KEYS.get(key);
  if (removed !== undefined) return new ConfigurationError('INVALID_CONFIG', `${where} sets ${key}, which targets no longer accept. ${removed}`);
  return new ConfigurationError(
    'INVALID_CONFIG',
    `${where} has unknown key "${key}"; a target is { name?, engine, appIdentity?, environment?, needs?, trace?, video?, fullyParallel?, failOnAppError?, tests?, grep?, grepInvert? }${didYouMean(key, [...TARGET_KEYS])}`,
  );
}

function resolveNeeds(needs: unknown, service: string | undefined, where: string): readonly string[] {
  if (needs !== undefined && !isPlainObject(needs)) {
    throw new ConfigurationError('INVALID_CONFIG', `${where} needs must be an object of services, like needs: { email }, got ${describeValue(needs)}`);
  }
  const names = Object.keys(needs ?? {});
  return Object.freeze(service === undefined ? names : [service, ...names.filter((name) => name !== service)]);
}

export function resolveTargets(
  declared: unknown,
  projectRoot: string,
  settings: (
    target: Pick<Target, 'trace' | 'video' | 'fullyParallel' | 'failOnAppError' | 'tests' | 'grep' | 'grepInvert'>,
    where: string,
  ) => Pick<ResolvedTarget, 'trace' | 'video' | 'fullyParallel' | 'failOnAppError' | 'tests' | 'grep' | 'grepInvert'>,
): readonly ResolvedTarget[] {
  if (declared === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "targets is required: declare at least one target, e.g. targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }] (import { web } from '@e2e-dev/web')",
    );
  }
  if (!Array.isArray(declared) || declared.length === 0) {
    const message = isRecord(declared)
      ? "targets must be a non-empty array, not an object; put each target in a list with name, e.g. targets: [{ name: 'web', engine: web({ app: { url: 'http://localhost:3000' } }) }]"
      : "targets must be a non-empty array, e.g. targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }]";
    throw new ConfigurationError('INVALID_CONFIG', message);
  }
  const seen = new Set<string>();
  const defaulted = new Set<string>();
  return (declared as readonly unknown[]).map((entry, index): ResolvedTarget => {
    if (!isRecord(entry)) throw new ConfigurationError('INVALID_CONFIG', `targets[${index}] must be an object, got ${describeValue(entry)}`);
    const target = entry as Partial<Target>;
    const where = typeof target.name === 'string' ? `target "${target.name}"` : `targets[${index}]`;
    if ('platform' in entry && target.engine === undefined) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where} needs an engine, and the engine sets the platform. For tests that do not drive a UI, use engine: defineEngine({ name: 'empty', version: '1.0.0', platform: ${describeValue(entry['platform'])}, appIdentity: () => 'empty' }) from e2e/engine`,
      );
    }
    for (const key of Object.keys(target)) {
      if (!TARGET_KEYS.has(key)) throw unknownTargetKey(where, key);
    }
    if (target.engine === undefined) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where} needs an engine: name the one that drives it, such as web({ app: { url } }) from @e2e-dev/web, mobile({ platform, app: { bundleId } }) from @e2e-dev/mobile, or your own defineEngine(...)`,
      );
    }
    const rawEngine: unknown = target.engine;
    if (typeof rawEngine !== 'object' || rawEngine === null) {
      const fnName = typeof rawEngine === 'function' && rawEngine.name !== '' ? `the function ${rawEngine.name}` : undefined;
      const type = rawEngine === null ? 'null' : fnName ?? `a ${typeof rawEngine}`;
      const got = typeof rawEngine === 'string' ? `the string ${JSON.stringify(rawEngine)}` : type;
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where} engine must be an engine, got ${got}; call the engine's factory: web({ app: { url } }) from @e2e-dev/web, mobile({ platform, app: { bundleId } }) from @e2e-dev/mobile, or your own defineEngine(...)`,
      );
    }
    const problem = engineProblem(target.engine);
    if (problem !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', `${where} ${problem}`);
    }
    const { engine } = target;
    const { platform } = engine;
    const name = targetName(target, platform);
    if (typeof name !== 'string' || !TARGET_NAME_PATTERN.test(name)) {
      const source = target.name === undefined ? " (defaulted from the engine's platform)" : '';
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `invalid target name ${JSON.stringify(name)}${source}; target names are limited to ASCII letters, numbers, "_", "-", and ".", and cannot be only dots`,
      );
    }
    if (seen.has(name)) {
      const hint =
        target.name === undefined || defaulted.has(name)
          ? "; a target without a name is named after its engine's platform, so name one of them"
          : '';
      throw new ConfigurationError('INVALID_CONFIG', `duplicate target name "${name}"${hint}`);
    }
    seen.add(name);
    if (target.name === undefined) defaulted.add(name);
    return {
      name,
      index,
      platform,
      engine,
      ...resolveTargetIdentity(engine, projectRoot, target, name),
      needs: resolveNeeds(target.needs, engine.service, where),
      unreachableHint: engine.service === undefined
        ? "start the app there, point the engine's app at where it runs, or serve it from a server() service so the runner starts it"
        : `check that service "${engine.service}" still serves the app. Set log on its server() to keep its output; with reuseExisting the runner may use a process it did not start`,
      ...settings(target, where),
    };
  });
}

export function digestTargets(targets: readonly ResolvedTarget[], configTests: readonly string[]) {
  return targets.map(({ name, platform, engine, appIdentity, environment, tests, grep, grepInvert }) => obj({
    name,
    platform,
    identity: appIdentity,
    environment,
    tests: sameTests(tests, configTests) ? undefined : tests,
    grep: grep?.map(String),
    grepInvert: grepInvert?.map(String),
    engine: obj({
      name: engine.name,
      version: engine.version,
      platform: engine.platform,
      service: engine.service,
    }),
  }));
}

export function sameTests(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}
