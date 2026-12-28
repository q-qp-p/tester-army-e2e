import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { discoverConfig, missingConfigError } from '../../src/config/load.ts';
import { sessionHints } from '../../src/session-tools/surface.ts';
import { digestTargets } from '../../src/config/targets.ts';
import { isCiMode, resolveProjectConfig, type CliOverrides } from '../../src/config/project.ts';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { ConfigurationError, defineEngine } from '@e2e-dev/core/lib/engine/index';
import { secrets } from '@e2e-dev/core/lib/secrets';
import { server } from '../../src/config/server.ts';
import type { Target } from '../../src/types/project.ts';
import type { ServerOptions } from '../../src/types/services.ts';
import { dot, junit, line, list } from '../../src/reporters.ts';
import type { BuiltinReporter, E2EConfig, FinishedRun, Reporter, TestFilter } from '../../src/run-types.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { invalid } from '../helpers/invalid.ts';
import { startWith, stubEngine } from '../helpers/fake-engine.ts';

const ROOT = '/tmp/e2e-config-project';
const BASE_ENV = {} as NodeJS.ProcessEnv;
const WEB = { name: 'web', engine: stubEngine('web') } as const;
const TARGETS = [WEB];

function streamOf(reporter: Reporter): 'stdout' | 'stderr' | undefined {
  const spies = (['stdout', 'stderr'] as const).map((stream) => [stream, vi.spyOn(process[stream], 'write').mockImplementation(() => true)] as const);
  try {
    reporter.onSummary?.([{ label: 'Report', text: 'report.json' }], {} as FinishedRun);
    return spies.find(([, spy]) => spy.mock.calls.length > 0)?.[0];
  } finally {
    for (const [, spy] of spies) spy.mockRestore();
  }
}

function resolve(raw: Partial<E2EConfig>, env: NodeJS.ProcessEnv = BASE_ENV) {
  return resolveConfig({ targets: TARGETS, ...raw }, { projectRoot: ROOT, env });
}

function fakeEngine() {
  return defineEngine({ name: 'fake', version: '1.0.0', platform: 'web', appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([]) }) });
}

type TargetFields = Pick<Target, 'appIdentity' | 'environment' | 'needs'>;

function declaredTarget(fields: TargetFields = {}): Target {
  return { ...WEB, engine: fakeEngine(), ...fields };
}

function resolveTarget(fields: TargetFields = {}) {
  return resolve({ targets: [declaredTarget(fields)] }).targets[0]!;
}

type ServerFixture = Omit<ServerOptions, 'port'> & { readonly port?: number };

function serverOf(options: ServerFixture) {
  return resolveConfig({ targets: TARGETS, services: { app: server({ port: 3000, ...options }) } }, { projectRoot: ROOT, env: BASE_ENV }).services[0]?.service;
}

async function startedLog(log: string, projectRoot = ROOT) {
  const service = server({ executable: 'x', port: 3000, log });
  return service.start({ signal: AbortSignal.abort(), services: {}, projectRoot, env: BASE_ENV, notice: () => undefined, fail: () => undefined }).next();
}

describe('CI mode', () => {
  it('is active unless CI is empty, 0, or false (case-insensitive)', () => {
    expect(isCiMode({} as NodeJS.ProcessEnv)).toBe(false);
    expect(isCiMode({ CI: '' } as NodeJS.ProcessEnv)).toBe(false);
    expect(isCiMode({ CI: '0' } as NodeJS.ProcessEnv)).toBe(false);
    expect(isCiMode({ CI: 'False' } as NodeJS.ProcessEnv)).toBe(false);
    expect(isCiMode({ CI: 'true' } as NodeJS.ProcessEnv)).toBe(true);
    expect(isCiMode({ CI: '1' } as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe('resolveConfig', () => {
  it('applies specification defaults, and CI overrides for retries and workers only', () => {
    const config = resolve({});
    expect(config).toMatchObject({
      timeout: 120_000,
      launchTimeout: 60_000,
      actionTimeout: 30_000,
      assertionTimeout: 5_000,
      toPass: { timeout: 0, intervals: [100, 250, 500, 1000] },
      pollIntervals: [100, 250, 500, 1000],
      toHaveScreenshot: { threshold: 0.2, maxDiffPixels: undefined, maxDiffPixelRatio: undefined, scale: 'css' },
      cleanupTimeout: 30_000,
      maxDuration: undefined,
      retries: 0,
      failOnSkippedFailure: false,
      telemetry: true,
      ignoreSnapshots: false,
      artifactStore: undefined,
      filters: [],
      tests: ['tests/**/*.e2e.ts'],
      output: path.join(ROOT, '.e2e'),
      snapshotPathTemplate: '{testFilePath}-snapshots/{arg}-{target}-{platform}{ext}',
    });
    expect(config.cache.dir).toBe(path.join(ROOT, '.e2e', 'cache'));
    expect(config.targets[0]!.trace).toEqual({ mode: 'retain-on-failure', source: 'default' });
    expect(config.targets[0]!.video).toEqual({ mode: 'off', source: 'default' });
    expect(config.targets[0]).toMatchObject({ environment: 'test', needs: [] });
    expect(config.reporters.map((reporter) => reporter.name)).toEqual(['list']);

    const ci = resolve({}, { ...BASE_ENV, CI: '1' } as NodeJS.ProcessEnv);
    expect(ci.retries).toBe(1);
    expect(ci.workers).toBe(1);
    expect(ci.targets[0]!.trace).toEqual({ mode: 'retain-on-failure', source: 'default' });
    expect(ci.targets[0]!.video).toEqual({ mode: 'off', source: 'default' });
  });

  it('validates top-level boolean switches and lets --ignore-snapshots win without masking invalid config', () => {
    expect(resolve({ failOnSkippedFailure: true }).failOnSkippedFailure).toBe(true);
    expect(resolve({ telemetry: false }).telemetry).toBe(false);
    expect(resolve({ ignoreSnapshots: true }).ignoreSnapshots).toBe(true);
    expect(
      resolveConfig({ targets: TARGETS, ignoreSnapshots: false }, { projectRoot: ROOT, env: BASE_ENV, cli: { ignoreSnapshots: true } }).ignoreSnapshots,
    ).toBe(true);

    expect(() => resolve(invalid({ failOnSkippedFailure: 'true' }))).toThrow(/failOnSkippedFailure must be a boolean/);
    expect(() => resolve(invalid({ telemetry: 'false' }))).toThrow(/telemetry must be a boolean/);
    expect(() =>
      resolveConfig(invalid({ targets: TARGETS, ignoreSnapshots: 'true' }), { projectRoot: ROOT, env: BASE_ENV, cli: { ignoreSnapshots: true } }),
    ).toThrow(/^ignoreSnapshots must be a boolean/);
  });

  it('resolves target-inherited boolean options (fullyParallel, failOnAppError) with precedence and validation', () => {
    const parallelTargets: Target[] = [
      { name: 'plain', engine: stubEngine('web') },
      { name: 'on', engine: stubEngine('web'), fullyParallel: true },
      { name: 'off', engine: stubEngine('web'), fullyParallel: false },
    ];
    const parallel = (config: Partial<E2EConfig>, cli: CliOverrides = {}) =>
      resolveConfig({ targets: parallelTargets, ...config }, { projectRoot: ROOT, env: BASE_ENV, cli }).targets.map((target) => target.fullyParallel);
    expect(parallel({})).toEqual([false, true, false]);
    expect(parallel({ fullyParallel: true })).toEqual([true, true, false]);
    expect(parallel({}, { fullyParallel: true })).toEqual([true, true, true]);
    expect(() => resolve(invalid({ fullyParallel: 'true' }))).toThrow(/^fullyParallel must be a boolean/);
    expect(() =>
      resolveConfig(invalid({ targets: [{ ...WEB, fullyParallel: 1 }] }), { projectRoot: ROOT, env: BASE_ENV, cli: { fullyParallel: true } }),
    ).toThrow('target "web" fullyParallel must be a boolean');

    const errorTargets: Target[] = [
      { name: 'plain', engine: stubEngine('web') },
      { name: 'on', engine: stubEngine('web'), failOnAppError: true },
      { name: 'off', engine: stubEngine('web'), failOnAppError: false },
    ];
    const appErrors = (config: Partial<E2EConfig>) =>
      resolveConfig({ targets: errorTargets, ...config }, { projectRoot: ROOT, env: BASE_ENV }).targets.map((target) => target.failOnAppError);
    expect(appErrors({})).toEqual([false, true, false]);
    expect(appErrors({ failOnAppError: true })).toEqual([true, true, false]);
    expect(appErrors({ failOnAppError: false })).toEqual([false, true, false]);
    expect(() => resolve(invalid({ failOnAppError: 'true' }))).toThrow(/^failOnAppError must be a boolean/);
    expect(() => resolve(invalid({ targets: [{ ...WEB, failOnAppError: null }] }))).toThrow('target "web" failOnAppError must be a boolean');
  });

  it("resolves a target's own tests in place of the config's, and keeps the digest of a config with none", () => {
    const config = resolve({ tests: 'tests/**/*.e2e.ts', targets: [{ ...WEB, tests: ['api/**/*.e2e.ts', '!api/wip/**'] }, { name: 'ui', engine: stubEngine('web') }] });
    expect(config.targets.map((target) => target.tests)).toEqual([['api/**/*.e2e.ts', '!api/wip/**'], ['tests/**/*.e2e.ts']]);
    expect(config.tests).toEqual(['tests/**/*.e2e.ts']);
    const restated = resolve({ targets: [{ ...WEB, tests: 'tests/**/*.e2e.ts' }] });
    expect(restated.targets.map((target) => target.tests)).toEqual([['tests/**/*.e2e.ts']]);
    expect(restated.configDigest).toBe(resolve({}).configDigest);
    expect(digestTargets(config.targets, config.tests).map((target) => 'tests' in target)).toEqual([true, false]);
    expect(resolve({ targets: [{ ...WEB, grep: /smoke/ }] }).configDigest).not.toBe(resolve({}).configDigest);
    expect(resolve({ targets: [{ ...WEB, grepInvert: /slow/ }] }).configDigest).not.toBe(resolve({}).configDigest);
    expect(resolve({ targets: [{ ...WEB, tests: 'api/**/*.e2e.ts' }] }).configDigest).not.toBe(resolve({}).configDigest);
    expect(() => resolve(invalid({ targets: [{ ...WEB, tests: [] }] }))).toThrow('target "web" tests must not be empty');
    expect(() => resolve(invalid({ targets: [{ ...WEB, tests: [3] }] }))).toThrow('target "web" tests must be a glob or a list of globs relative to the project root, got 3 in the list');
    const holed: RegExp[] = [];
    holed.length = 1;
    expect(() => resolve(invalid({ targets: [{ ...WEB, grep: holed }] }))).toThrow('target "web" grep must be a RegExp or a non-empty list of RegExps, got undefined in the list');
  });

  it('defaults each toPass and expect.toHaveScreenshot option independently, and maps expect.* aliases', () => {
    expect(resolve({ toPass: {} }).toPass).toEqual({ timeout: 0, intervals: [100, 250, 500, 1000] });
    expect(resolve({ toPass: { timeout: 200 } }).toPass).toEqual({ timeout: 200, intervals: [100, 250, 500, 1000] });
    expect(resolve({ toPass: { intervals: [5, 10] } }).toPass).toEqual({ timeout: 0, intervals: [5, 10] });
    expect(resolve({ toPass: { timeout: 2 ** 31 - 1 } }).toPass.timeout).toBe(2 ** 31 - 1);

    const defaults = { threshold: 0.2, maxDiffPixels: undefined, maxDiffPixelRatio: undefined, scale: 'css' };
    expect(resolve({ expect: { toHaveScreenshot: {} } }).toHaveScreenshot).toEqual(defaults);
    expect(resolve({ expect: { toHaveScreenshot: { maxDiffPixels: 0 } } }).toHaveScreenshot).toEqual({ ...defaults, maxDiffPixels: 0 });
    expect(resolve({ expect: { toHaveScreenshot: { threshold: 0, maxDiffPixels: 50, maxDiffPixelRatio: 1, scale: 'device' } } }).toHaveScreenshot).toEqual({
      threshold: 0,
      maxDiffPixels: 50,
      maxDiffPixelRatio: 1,
      scale: 'device',
    });

    const grouped = resolve({ expect: { timeout: 250, toPass: { timeout: 200 } } });
    const flat = resolve({ assertionTimeout: 250, toPass: { timeout: 200 } });
    expect(grouped.assertionTimeout).toBe(250);
    expect(grouped.toPass).toEqual({ timeout: 200, intervals: [100, 250, 500, 1000] });
    expect(grouped.configDigest).toBe(flat.configDigest);
    expect(grouped.configDigest).not.toBe(resolve({}).configDigest);
    expect(
      resolveConfig({ targets: TARGETS, expect: { timeout: 250 } }, { projectRoot: ROOT, env: BASE_ENV, cli: { assertionTimeout: 900 } }).assertionTimeout,
    ).toBe(900);
  });

  it('takes the expect.poll intervals from expect.poll alone, and digests them', () => {
    const polled = resolve({ expect: { poll: { intervals: [100] } } });
    expect(polled.pollIntervals).toEqual([100]);
    expect(polled.toPass.intervals).toEqual([100, 250, 500, 1000]);
    expect(resolve({ expect: { toPass: { intervals: [5] } } }).pollIntervals).toEqual([100, 250, 500, 1000]);
    expect(resolve({ expect: { poll: {} } }).pollIntervals).toEqual([100, 250, 500, 1000]);
    expect(polled.configDigest).not.toBe(resolve({}).configDigest);
    expect(polled.configDigest).not.toBe(resolve({ expect: { poll: { intervals: [200] } } }).configDigest);
  });

  it.each([
    { raw: { toPass: null }, message: 'toPass must be an object, got null' },
    { raw: { toPass: { tiemout: 200 } }, message: 'toPass has unknown key "tiemout"; did you mean "timeout"?' },
    { raw: { toPass: { timeout: -1 } }, message: 'toPass.timeout must be a positive safe integer of milliseconds, got -1' },
    { raw: { toPass: { timeout: 2 ** 31 } }, message: 'toPass.timeout must be at most 2147483647 milliseconds, got 2147483648' },
    { raw: { toPass: { intervals: [] } }, message: 'toPass.intervals must be a non-empty array of milliseconds' },
    { raw: { toPass: { intervals: [10, 0] } }, message: 'toPass.intervals[1] must be a positive safe integer of milliseconds, got 0' },
    { raw: { expect: null }, message: 'expect must be an object, got null' },
    { raw: { expect: { toHaveScreenshots: {} } }, message: 'expect has unknown key "toHaveScreenshots"; did you mean "toHaveScreenshot"?' },
    { raw: { expect: { timeout: 250 }, assertionTimeout: 250 }, message: 'assertionTimeout and expect.timeout are both set; keep expect.timeout' },
    { raw: { expect: { toPass: {} }, toPass: {} }, message: 'toPass and expect.toPass are both set; keep expect.toPass' },
    { raw: { expect: { timeout: '5s' } }, message: 'expect.timeout must be a positive safe integer of milliseconds, got "5s"' },
    { raw: { expect: { poll: 100 } }, message: 'expect.poll must be an object, got 100' },
    { raw: { expect: { poll: { interval: 100 } } }, message: 'expect.poll has unknown key "interval"; did you mean "intervals"?' },
    { raw: { expect: { poll: { intervals: [] } } }, message: 'expect.poll.intervals must be a non-empty array of milliseconds' },
    { raw: { expect: { poll: { intervals: [10, 0] } } }, message: 'expect.poll.intervals[1] must be a positive safe integer of milliseconds, got 0' },
    { raw: { expect: { toHaveScreenshot: null } }, message: 'expect.toHaveScreenshot must be an object, got null' },
    { raw: { expect: { toHaveScreenshot: { treshold: 0.1 } } }, message: 'expect.toHaveScreenshot has unknown key "treshold"; did you mean "threshold"?' },
    { raw: { expect: { toHaveScreenshot: { threshold: 1.5 } } }, message: 'expect.toHaveScreenshot.threshold must be a number from 0 to 1, got 1.5' },
    { raw: { expect: { toHaveScreenshot: { maxDiffPixelRatio: Number.NaN } } }, message: 'expect.toHaveScreenshot.maxDiffPixelRatio must be a number from 0 to 1, got NaN' },
    { raw: { expect: { toHaveScreenshot: { maxDiffPixels: 1.5 } } }, message: 'expect.toHaveScreenshot.maxDiffPixels must be a whole number of pixels, 0 or more, got 1.5' },
    { raw: { expect: { toHaveScreenshot: { scale: 'native' } } }, message: 'expect.toHaveScreenshot.scale must be "css" or "device", got "native"' },
  ])('refuses invalid expect/toPass config: $message', ({ raw, message }) => {
    expect(() => resolve(invalid(raw))).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message }));
  });

  it('validates tests as globs at resolution, not at collection', () => {
    const failure = (raw: Partial<E2EConfig>): { code: string; message: string } => {
      try {
        resolve(raw);
      } catch (error) {
        return error as { code: string; message: string };
      }
      throw new Error('resolved');
    };
    const shape = 'tests must be a glob or a list of globs relative to the project root';
    expect(failure({ tests: 5 } as never)).toMatchObject({ code: 'INVALID_CONFIG', message: `${shape}, got 5` });
    expect(failure({ tests: [1] } as never)).toMatchObject({ code: 'INVALID_CONFIG', message: `${shape}, got 1 in the list` });
    expect(failure({ tests: '' })).toMatchObject({ code: 'INVALID_CONFIG', message: `${shape}, got "" in the list` });
    expect(failure({ tests: [] })).toMatchObject({ code: 'INVALID_CONFIG', message: 'tests must not be empty' });
    expect(failure({ tests: ['tests/**foo/*.ts'] })).toMatchObject({
      code: 'INVALID_GLOB',
      message: "'**' must be a complete path segment: tests/**foo/*.ts",
    });
    expect(failure({ tests: ['!tests/wip/**'] })).toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'tests has only "!" exclusions, which select nothing; add a glob that selects files, such as ["tests/**/*.e2e.ts", "!tests/wip/**"]',
    });
    expect(failure({ tests: ['tests/**/*.e2e.ts', '!tests/{a,b}/**'] })).toMatchObject({ code: 'INVALID_GLOB' });
    expect(resolve({ tests: ['tests/**/*.e2e.ts', '!tests/wip/**'] }).tests).toEqual(['tests/**/*.e2e.ts', '!tests/wip/**']);
    expect(resolve({ tests: 'e2e/*.e2e.ts' }).tests).toEqual(['e2e/*.e2e.ts']);
    expect(resolve({ tests: ['tests/**/*.e2e.ts', 'tests/**/*.e2e.ts', 'e2e/*.e2e.ts'] }).tests).toEqual([
      'tests/**/*.e2e.ts',
      'e2e/*.e2e.ts',
    ]);
  });

  it('refuses a wildcard-free tests entry that names a directory, which a glob would read as a file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-tests-dir-'));
    const resolveIn = (tests: string[]) => resolveConfig({ targets: TARGETS, tests }, { projectRoot: root, env: BASE_ENV });
    try {
      fs.mkdirSync(path.join(root, 'tests', 'wip'), { recursive: true });
      fs.writeFileSync(path.join(root, 'tests', 'wip', 'a.e2e.ts'), '');
      expect(() => resolveIn(['tests/**/*.e2e.ts', '!tests/wip'])).toThrow(
        expect.objectContaining({
          code: 'INVALID_GLOB',
          message: 'tests entry "!tests/wip" names a directory, and a glob names files, so it excludes nothing; write "!tests/wip/**" to exclude everything under it',
        }),
      );
      expect(() => resolveIn(['./tests'])).toThrow(
        expect.objectContaining({
          code: 'INVALID_GLOB',
          message: 'tests entry "./tests" names a directory, and a glob names files, so it selects nothing; write "tests/**/*.e2e.ts" to select the test files under it',
        }),
      );
      expect(resolveIn(['tests/**/*.e2e.ts', '!tests/wip/**']).tests).toEqual(['tests/**/*.e2e.ts', '!tests/wip/**']);
      expect(resolveIn(['tests/**/*.e2e.ts', '!tests/wip/a.e2e.ts', '!tests/gone']).tests).toHaveLength(3);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('validates snapshotPathTemplate tokens, suffix, unsafe characters, and path containment', () => {
    expect(resolve({ snapshotPathTemplate: '__screenshots__/{testFileDir}/{testFileName}/{arg}.png' }).snapshotPathTemplate).toBe(
      '__screenshots__/{testFileDir}/{testFileName}/{arg}.png',
    );
    const bad: readonly (readonly [unknown, string])[] = [
      [' ', 'snapshotPathTemplate must be a non-empty string, got " "'],
      ['{testDir}/{arg}{ext}', 'snapshotPathTemplate has unknown token {testDir}; expected one of {testFilePath}, {testFileDir}, {testFileName}, {arg}, {target}, {platform}, {ext}'],
      ['{platfrom}/{arg}{ext}', 'snapshotPathTemplate has unknown token {platfrom}; did you mean "platform"?'],
      ['shots/{testFileName}{ext}', "snapshotPathTemplate must contain {arg}, the screenshot's name, or every screenshot of a test file would share one file"],
      ['shots/{arg}', 'snapshotPathTemplate must end with {ext} or .png, got "shots/{arg}"'],
      ['shots/{target}:{arg}{ext}', 'snapshotPathTemplate must not contain <, >, :, ", |, ?, *, or a control character, which Windows refuses in a file name, got "shots/{target}:{arg}{ext}"'],
      ['/shots/{arg}{ext}', 'snapshotPathTemplate must be a path inside the project, relative to its root, got "/shots/{arg}{ext}"'],
      ['../shots/{arg}{ext}', 'snapshotPathTemplate must be a path inside the project, relative to its root, got "../shots/{arg}{ext}"'],
      ['.{testFileDir}./{arg}{ext}', 'snapshotPathTemplate must be a path inside the project, relative to its root, got ".{testFileDir}./{arg}{ext}"'],
    ];
    for (const [value, message] of bad) {
      expect(() => resolve(invalid({ snapshotPathTemplate: value }))).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message }));
    }
  });

  it('applies duration and integer bounds to config keys and CLI overrides, without hiding invalid config values', () => {
    const resolveWith = (raw: Partial<E2EConfig>, cli: CliOverrides) =>
      resolveConfig({ targets: TARGETS, ...raw }, { projectRoot: ROOT, env: BASE_ENV, cli });

    expect(() => resolveWith({}, { workers: 0 })).toThrow(/--workers must be an integer from 1 through 1024/);
    expect(() => resolveWith({}, { retries: 11 })).toThrow(/--retries must be an integer from 0 through 10/);
    expect(resolveWith({}, { workers: 3 }).workers).toBe(3);

    expect(() => resolve({ timeout: '30s' } as never)).toThrow('timeout must be a positive safe integer of milliseconds, got "30s"');
    expect(() => resolve({ launchTimeout: 0 })).toThrow('launchTimeout must be a positive safe integer of milliseconds, got 0');
    for (const key of ['timeout', 'launchTimeout', 'actionTimeout', 'assertionTimeout', 'cleanupTimeout', 'maxDuration'] as const) {
      expect(resolve({ [key]: 2 ** 31 - 1 })[key]).toBe(2 ** 31 - 1);
      expect(() => resolve({ [key]: 2 ** 31 })).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: `${key} must be at most 2147483647 milliseconds, got 2147483648` }),
      );
    }

    expect(resolveWith({ actionTimeout: 20_000, assertionTimeout: 8_000 }, { actionTimeout: 3_000 })).toMatchObject({
      actionTimeout: 3_000,
      assertionTimeout: 8_000,
    });
    expect(resolveWith({ actionTimeout: 20_000, assertionTimeout: 8_000 }, { assertionTimeout: 500 })).toMatchObject({
      actionTimeout: 20_000,
      assertionTimeout: 500,
    });
    expect(resolveWith({}, { actionTimeout: 2 ** 31 - 1 }).actionTimeout).toBe(2 ** 31 - 1);
    expect(() => resolveWith({}, { actionTimeout: 0 })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: '--action-timeout must be a positive safe integer of milliseconds, got 0' }),
    );
    expect(() => resolveWith({}, { assertionTimeout: 2 ** 31 })).toThrow('--assertion-timeout must be at most 2147483647 milliseconds, got 2147483648');
    expect(() => resolveWith({ actionTimeout: '30s' as never }, { actionTimeout: 3_000 })).toThrow(
      'actionTimeout must be a positive safe integer of milliseconds, got "30s"',
    );
    expect(() => resolveWith({ assertionTimeout: 0 }, { assertionTimeout: 1_000 })).toThrow(
      'assertionTimeout must be a positive safe integer of milliseconds, got 0',
    );
  });

  it('requires explicit targets and rejects unknown, removed, or foreign top-level keys with guidance', () => {
    expect(() => resolveConfig({} as E2EConfig, { projectRoot: ROOT, env: BASE_ENV })).toThrow(/targets is required.*web\(\{ app: \{ url:/);
    expect(() => resolve({ targets: {} as never })).toThrow(/targets must be a non-empty array, not an object/);
    expect(() => resolve({ model: 'openai/gpt-5' } as never)).toThrow(/agents: \{ default: \{ model:/);
    expect(() => resolve({ browser: 'chromium' } as never)).toThrow(/browser is an engine option/);
    expect(() => resolve({ headless: false } as never)).toThrow(/pass --headed on the CLI/);
    expect(() => resolve({ app: { url: 'http://127.0.0.1:4000' } } as never)).toThrow(
      'unknown config key "app"; the engine takes the app under test: targets: [{ engine: web({ app: { url } }) }] for a browser',
    );
    expect(() => resolve({ targets: [{ ...WEB, app: { url: 'http://127.0.0.1:4000' } }] } as never)).toThrow(
      /^target "web" sets app, which targets no longer accept\. The engine factory takes the app under test: web\(\{ app: \{ url \} \}\)/,
    );
    for (const key of ['command', 'readyUrl']) {
      expect(() => resolve({ targets: [{ ...WEB, [key]: 'x' } as never] })).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining(`target "web" sets ${key}, which targets no longer accept. Declare the process in services with server(`) }),
      );
    }
    expect(() => resolve({ target: [] } as never)).toThrow('unknown config key "target"; did you mean "targets"?');
    expect(() => resolve({ testDir: 'tests' } as never)).toThrow(
      'unknown config key "testDir"; test files are selected by tests, a glob such as "tests/**/*.e2e.ts"',
    );
    expect(() => resolve({ specVersion: 1 } as never)).toThrow(/specVersion was removed/);
  });

  it('defaults environment to test whatever the app, and takes one of the three', () => {
    expect(resolveTarget().environment).toBe('test');
    expect(resolveTarget({ environment: 'production' }).environment).toBe('production');
    expect(() => resolveTarget({ environment: 'prod' as never })).toThrow(/^target "web" environment must be one of test, staging, production, got "prod"$/);
  });

  it('validates target names, defaulted names, engine shape, and removed target platform', () => {
    const ios = stubEngine('ios', 'fake-ios');
    const android = stubEngine('android');
    expect(resolve({ targets: [{ engine: ios }, { engine: android }] }).targets).toMatchObject([
      { name: 'ios', platform: 'ios', engine: ios },
      { name: 'android', platform: 'android', engine: android },
    ]);
    expect(resolve({ targets: [{ name: 'phone', engine: ios }] }).targets[0]).toMatchObject({ name: 'phone', platform: 'ios' });

    const plain = { name: 'plain', version: '1', platform: 'web', appIdentity: () => 'plain' };
    expect(resolve({ targets: [{ ...WEB, engine: plain }] }).targets[0]?.engine).toBe(plain);

    expect(() => resolve({ targets: [{ name: 'bad name', engine: stubEngine('web') }] })).toThrow(
      'invalid target name "bad name"; target names are limited to ASCII letters, numbers, "_", "-", and "."',
    );
    expect(() => resolve({ targets: [{ engine: stubEngine('bad name') }] })).toThrow(
      'invalid target name "bad name" (defaulted from the engine\'s platform)',
    );
    for (const dots of ['.', '..', '...']) {
      expect(() => resolve({ targets: [{ name: dots, engine: stubEngine('web') }] })).toThrow(
        `invalid target name "${dots}"; target names are limited to ASCII letters, numbers, "_", "-", and ".", and cannot be only dots`,
      );
    }
    expect(resolve({ targets: [{ name: '.hidden', engine: stubEngine('web') }, { name: 'v1.2', engine: stubEngine('web') }] }).targets.map((target) => target.name)).toEqual([
      '.hidden',
      'v1.2',
    ]);

    expect(() => resolve({ targets: [{ name: 'web', engine: stubEngine('web') }, { name: 'web', engine: stubEngine('web') }] })).toThrow(
      /duplicate target name "web"$/,
    );
    const hint = "a target without a name is named after its engine's platform, so name one of them";
    expect(() => resolve({ targets: [{ engine: stubEngine('ios') }, { engine: stubEngine('ios') }] })).toThrow(`duplicate target name "ios"; ${hint}`);
    expect(() => resolve({ targets: [{ name: 'web', engine: stubEngine('ios') }, { engine: stubEngine('web') }] })).toThrow(`duplicate target name "web"; ${hint}`);
    expect(() => resolve({ targets: [{ engine: stubEngine('web') }, { name: 'web', engine: stubEngine('ios') }] })).toThrow(`duplicate target name "web"; ${hint}`);

    expect(() => resolve({ targets: [{ engine: fakeEngine(), browser: 'x' }] } as never)).toThrow('targets[0] has unknown key "browser"');
    expect(() => resolve({ targets: [{}] } as never)).toThrow('targets[0] needs an engine');
    expect(() => resolve({ targets: [{ name: 'api' }] } as never)).toThrow('target "api" needs an engine');
    expect(() => resolve({ targets: [{ ...WEB, engine: 'playwright' }] } as never)).toThrow(
      'target "web" engine must be an engine, got the string "playwright"; call the engine\'s factory',
    );
    const web = () => ({});
    expect(() => resolve({ targets: [{ ...WEB, engine: web }] } as never)).toThrow(
      'target "web" engine must be an engine, got the function web; call the engine\'s factory',
    );
    expect(() => resolve({ targets: [{ ...WEB, engine: { name: 'x', version: '1' } }] } as never)).toThrow(
      'target "web" engine "x": platform must be a non-empty string',
    );
    expect(() => resolve({ targets: [{ name: 'default', platform: 'custom' }] } as never)).toThrow(
      `target "default" needs an engine, and the engine sets the platform. For tests that do not drive a UI, use engine: defineEngine({ name: 'empty', version: '1.0.0', platform: "custom", appIdentity: () => 'empty' }) from e2e/engine`,
    );
    expect(() => resolve({ targets: [{ name: 'phone', platform: 'ios', engine: ios }] } as never)).toThrow(
      'target "phone" sets platform, which targets no longer accept. A target gets its platform from the engine, so delete platform here or declare it on the engine',
    );
  });

  it('takes a server executable, and only strings in its args and env, naming secrets.get() for a handle', () => {
    expect(() => serverOf({ executable: 'node' })).not.toThrow();
    expect(() => server({ executable: '', port: 3000 })).toThrow(/^server\(\)\.executable is required/);
    expect(() => server({ executable: 'node', args: ['server.mjs', 3000] } as never)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'server().args[1] must be a string, got 3000' }),
    );
    expect(() => serverOf({ executable: 'node', env: { PORT: '3000', UNSET: undefined } } as never)).not.toThrow();
    expect(() => server({ executable: 'node', env: ['PORT=3000'] } as never)).toThrow(
      'server().env must be an object of variable names to strings, or a function that returns one',
    );
    expect(() => server({ executable: 'node', env: { PORT: 3000 } } as never)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'server().env.PORT must be a string, got 3000' }),
    );
    expect(() => server({ executable: 'node', env: { API_KEY: secrets.get('API_KEY') } } as never)).toThrow(
      expect.objectContaining({
        code: 'INVALID_CONFIG',
        message: expect.stringMatching(/^server\(\)\.env\.API_KEY must be a string, got secrets\.get\("API_KEY"\)/),
      }),
    );
    expect(() => `--token=${String(secrets.get('db'))}`).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('secrets.get("db") is a reference to a secret, not its value') }),
    );
  });

  it('takes inheritEnv names and trailing-* prefixes, refusing a bare * and a * anywhere else', () => {
    const inheritEnv = (patterns: unknown) => ({ executable: 'node', inheritEnv: patterns }) as never;
    expect(() => serverOf(inheritEnv(['DATABASE_URL', 'STRIPE_*']))).not.toThrow();
    expect(() => server(inheritEnv('DATABASE_URL'))).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'server().inheritEnv must be an array of variable names' }),
    );
    expect(() => server(inheritEnv(['*']))).toThrow(
      expect.objectContaining({
        code: 'INVALID_CONFIG',
        message: 'server().inheritEnv[0] cannot be "*": it would pass every variable to the app, model keys included; list the names or prefixes it needs',
      }),
    );
    for (const [entry, shown] of [['STRIPE*_KEY', '"STRIPE*_KEY"'], ['PORT=3000', '"PORT=3000"'], ['', '""']] as const) {
      expect(() => server(inheritEnv(['DATABASE_URL', entry]))).toThrow(
        expect.objectContaining({
          code: 'INVALID_CONFIG',
          message: `server().inheritEnv[1] must be a variable name or a prefix ending in * (such as "STRIPE_*"), got ${shown}`,
        }),
      );
    }
    expect(() => server(inheritEnv([42]))).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'server().inheritEnv[0] must be a string, got 42' }),
    );
  });

  it('rejects a server key the contract does not know, naming the nearest', () => {
    expect(() => server({ executable: 'node', arg: ['server.mjs'] } as never)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('server() has unknown key "arg"; did you mean "args"?') }),
    );
  });

  describe('server log', () => {
    it('accepts a relative or absolute path inside the project root when the server starts', async () => {
      await expect(startedLog('.e2e/app.log')).resolves.toMatchObject({ done: true });
      await expect(startedLog(`${ROOT}/.e2e/app.log`)).resolves.toMatchObject({ done: true });
    });

    it('rejects an empty log path', () => {
      for (const log of ['', '  ', 7]) {
        expect(() => server({ executable: 'x', log } as never)).toThrow(/^server\(\)\.log must be a non-empty path/);
      }
    });

    it('rejects a log path that leaves the project root or names the root itself when the server starts', async () => {
      for (const log of ['../app.log', '/tmp/elsewhere.log', '.']) {
        expect(() => serverOf({ executable: 'x', log })).not.toThrow();
        await expect(startedLog(log)).rejects.toThrow(/^server\(\)\.log must be a file inside the project root/);
      }
    });

    it('accepts an entry whose name merely starts with two dots', async () => {
      await expect(startedLog('..logs/out.log')).resolves.toMatchObject({ done: true });
      await expect(startedLog('..name')).resolves.toMatchObject({ done: true });
    });

    it('checks containment through symlinks and accepts a symlinked project root', async () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-log-root-'));
      const outsideRoot = /log must be a file inside the project root/;
      try {
        const root = path.join(base, 'project');
        const outside = path.join(base, 'outside');
        fs.mkdirSync(root);
        fs.mkdirSync(outside);
        fs.symlinkSync(outside, path.join(root, 'escape'));
        await expect(startedLog('escape/app.log', root)).rejects.toThrow(outsideRoot);
        await expect(startedLog('escape/not/yet/created/app.log', root)).rejects.toThrow(outsideRoot);
        fs.symlinkSync(path.join(outside, 'not-yet'), path.join(root, 'dangling'));
        await expect(startedLog('dangling/app.log', root)).rejects.toThrow(outsideRoot);
        await expect(startedLog('.e2e/logs/app.log', root)).resolves.toMatchObject({ done: true });
        const alias = path.join(base, 'alias');
        fs.symlinkSync(root, alias);
        await expect(startedLog('.e2e/logs/app.log', alias)).resolves.toMatchObject({ done: true });
        await expect(startedLog(path.join(alias, 'app.log'), alias)).resolves.toMatchObject({ done: true });
        await expect(startedLog('escape/app.log', alias)).rejects.toThrow(outsideRoot);
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    });
  });

  describe('server', () => {
    it('requires a valid fixed port or a way to use the port the runner picks', () => {
      expect(() => serverOf({ executable: 'x', port: 4100 })).not.toThrow();
      expect(() => server({ executable: 'node', args: ({ port }) => ['server.mjs', String(port)] })).not.toThrow();
      expect(() => server({ executable: 'node', args: ['server.mjs'], env: { PORT: '3000' } } as never)).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('args or env') }),
      );
      expect(() => server({ executable: 'x', port: 0 })).toThrow('server().port must be an integer from 1 through 65535, got 0; omit port to have each run pick a free one');
      for (const port of [65_536, 1.5, '3000']) {
        expect(() => server({ executable: 'x', port } as never)).toThrow(/^server\(\)\.port must be an integer from 1 through 65535/);
      }
    });

    it('accepts reuseExisting only beside a fixed port, and checks its shape', () => {
      expect(() => serverOf({ executable: 'pnpm', args: ['dev'], port: 3000, reuseExisting: true })).not.toThrow();
      expect(() => server({ executable: 'x', reuseExisting: true } as never)).toThrow(/^server\(\)\.reuseExisting needs a fixed port/);
      expect(() => server({ executable: 'x', port: 3000, reuseExisting: 'yes' as unknown as boolean })).toThrow(/^server\(\)\.reuseExisting must be a boolean/);
    });

    it('checks the host and readyPath at config load', () => {
      for (const host of ['::1', '[::1]', '0.0.0.0', 'localhost', 'app.internal', 'compose_app']) {
        expect(() => serverOf({ executable: 'x', port: 3000, host, readyPath: '/health' }), host).not.toThrow();
      }
      for (const host of ['a/b', 'localhost:3000', '[::1]:3000', 'not:a:host', 'foo[bar]', '127.0.0.1\\evil', 'app .internal', '999.0.0.1', '[127.0.0.1]', '']) {
        expect(() => server({ executable: 'x', port: 3000, host }), host).toThrow(
          expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^server\(\)\.host must be a host name or IP address/) }),
        );
      }
      expect(() => server({ executable: 'x', port: 3000, readyPath: 'health' })).toThrow(/^server\(\)\.readyPath must be a path starting with a single \//);
      expect(() => server({ executable: 'x', port: 3000, readyPath: '//other.host/health' })).toThrow(/^server\(\)\.readyPath must be a path starting with a single \//);
      expect(() => server({ executable: 'x', port: 3000, readyUrl: 'http://127.0.0.1:3000/health' } as never)).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('readyUrl') }),
      );
    });

    it('rejects non-positive-integer timeouts', () => {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5]) {
        expect(() => server({ executable: 'x', port: 3000, startupTimeout: value })).toThrow(/server\(\)\.startupTimeout must be a positive safe integer/);
        expect(() => server({ executable: 'x', port: 3000, shutdownTimeout: value })).toThrow(/server\(\)\.shutdownTimeout must be a positive safe integer/);
      }
      expect(serverOf({ executable: 'x', startupTimeout: 5_000, shutdownTimeout: 500 })).toMatchObject({ startupTimeout: 15_500, shutdownTimeout: 5_500 });
    });

    it('rejects timeouts a timer cannot wait for', () => {
      for (const key of ['startupTimeout', 'shutdownTimeout'] as const) {
        expect(serverOf({ executable: 'x', [key]: 2 ** 31 - 1 })).toMatchObject({ [key]: 2 ** 31 - 1 });
        expect(() => server({ executable: 'x', port: 3000, [key]: 2 ** 31 })).toThrow(
          expect.objectContaining({ code: 'INVALID_CONFIG', message: `server().${key} must be at most 2147483647 milliseconds, got 2147483648` }),
        );
      }
    });
  });

  describe('credentials and secrets', () => {
    it('resolves credentials with provider passwords, E2E_USER_* overrides, and missing/undefined fallbacks', () => {
      const provider = () => 'fresh-totp';
      const withProvider = resolve({ credentials: { admin: { username: 'admin', password: provider } } });
      expect(withProvider.credentials.get('admin')?.password).toMatchObject({ purpose: 'password', value: provider });

      const overridden = resolve(
        { credentials: { admin: { username: 'config-user', password: provider } } },
        { E2E_USER_ADMIN_USERNAME: 'env-user', E2E_USER_ADMIN_PASSWORD: 'rotated' },
      );
      expect(overridden.credentials.get('admin')?.username).toBe('env-user');
      expect(overridden.allSecrets.get('admin.password')?.value).toBe('rotated');

      const missingUser = { admin: { username: undefined as never, password: 'admin-pass' } };
      expect(resolve({ credentials: missingUser }, { E2E_USER_ADMIN_USERNAME: 'from-env' }).credentials.get('admin')?.username).toBe('from-env');
      expect(() => resolve({ credentials: missingUser })).toThrow(/credential "admin" has no username; set username or E2E_USER_ADMIN_USERNAME/);

      const fromEnv = resolve(
        { credentials: { admin: undefined } },
        { E2E_USER_ADMIN_USERNAME: 'from-env', E2E_USER_ADMIN_PASSWORD: 'from-env-pass' },
      ).credentials.get('admin');
      expect(fromEnv?.username).toBe('from-env');
      expect(fromEnv?.password.value).toBe('from-env-pass');
      expect(() => resolve({ credentials: { admin: undefined } })).toThrow(/credential "admin" has no username; set username or E2E_USER_ADMIN_USERNAME/);
    });

    it('rejects malformed credentials and empty passwords from config or env', () => {
      expect(() => resolve({ credentials: { admin: { username: 'admin', password: 42 as never } } })).toThrow(
        /password must be a non-empty string or a provider function/,
      );
      expect(() => resolve({ credentials: { admin: { username: (() => 'admin') as never, password: 'admin-pass' } } })).toThrow(
        expect.objectContaining({
          code: 'INVALID_CONFIG',
          message: 'credential "admin" username must be a string, got a function; only password may be a provider function',
        }),
      );
      expect(() => resolve({ credentials: { admin: { username: 'admin', password: 'admin-pass', usename: 'admin' } as never } })).toThrow(
        /unknown key "usename" in credential "admin"; a credential has username and password; did you mean "username"\?/,
      );
      expect(() => resolve({ credentials: { admin: null as never } })).toThrow(/credential "admin" must be an object of \{ username, password \}, got null/);
      expect(() => resolve({ credentials: { admin: { username: 'admin', password: '' } } })).toThrow(/password must be a non-empty string/);
      expect(() => resolve({ credentials: { admin: { username: 'admin', password: 'configured' } } }, { E2E_USER_ADMIN_PASSWORD: '' })).toThrow(
        /password must be a non-empty string/,
      );
    });

    it('resolves generic secrets, keeps secret and credential namespaces distinct, and rejects password-handle collisions', () => {
      const provider = () => 'fresh';
      const config = resolve(
        { secrets: { 'stripe-key': 'sk_test_123', totp: provider, rotated: 'stale' } },
        { ...BASE_ENV, E2E_SECRET_ROTATED: 'fresh-from-env' } as NodeJS.ProcessEnv,
      );
      expect(config.secrets.get('stripe-key')).toEqual({ name: 'stripe-key', purpose: 'generic-secret', value: 'sk_test_123' });
      expect(config.secrets.get('totp')?.value).toBe(provider);
      expect(config.secrets.get('rotated')?.value).toBe('fresh-from-env');

      for (const bad of ['', 42 as never, { value: 'v' } as never]) {
        expect(() => resolve({ secrets: { key: bad } })).toThrow(/secret "key" must be a non-empty string/);
      }
      expect(() => resolve({ secrets: { key: 'v' } }, { ...BASE_ENV, E2E_SECRET_KEY: '' } as NodeJS.ProcessEnv)).toThrow(/secret "key" must be/);

      const shared = resolve({ credentials: { admin: { username: 'u', password: 'password-1' } }, secrets: { admin: 'value-1' } });
      expect(shared.secrets.get('admin')).toMatchObject({ purpose: 'generic-secret', value: 'value-1' });
      expect(shared.credentials.get('admin')?.password).toMatchObject({ name: 'admin.password', purpose: 'password', value: 'password-1' });
      expect([...shared.allSecrets.keys()]).toEqual(['admin.password', 'admin']);
      expect([...shared.secrets.keys()]).toEqual(['admin']);
      expect(() =>
        resolve({ credentials: { admin: { username: 'u', password: 'password-1' } }, secrets: { 'admin.password': 'value-1' } }),
      ).toThrow(/secret "admin.password" has the name of credential "admin"'s password handle; rename the secret/);
    });

    it('refuses colliding E2E_SECRET_* or E2E_USER_* override variables without leaking values, while keeping namespaces apart', () => {
      const values = ['secret-value-a1', 'secret-value-b2', 'secret-value-c3'];
      const colliding = { 'api-key': values[0]!, api_key: values[1]! };
      for (const env of [BASE_ENV, { ...BASE_ENV, E2E_SECRET_API_KEY: 'rotated-value-z9' } as NodeJS.ProcessEnv]) {
        let error: unknown;
        try {
          resolve({ secrets: colliding }, env);
        } catch (caught) {
          error = caught;
        }
        expect(error).toMatchObject({ code: 'INVALID_CONFIG' });
        const message = (error as Error).message;
        expect(message).toBe(
          'secrets "api-key" and "api_key" share the override variable E2E_SECRET_API_KEY, so one value set there would replace all of them; rename all but one',
        );
        for (const value of [...values, 'rotated-value-z9']) expect(message).not.toContain(value);
      }
      expect(() => resolve({ secrets: { 'api.key': values[0]!, 'API-KEY': values[1]!, apikey: values[2]! } })).toThrow(
        /^secrets "api\.key" and "API-KEY" share the override variable E2E_SECRET_API_KEY/,
      );
      expect(() => resolve({ secrets: { 'a-b': values[0]!, a_b: values[1]!, 'a.b': values[2]! } })).toThrow(
        /^secrets "a-b", "a_b" and "a\.b" share/,
      );
      expect(() => resolve({ secrets: { 'pk-live': () => 'from-provider', pk_live: values[0]! } })).toThrow(/E2E_SECRET_PK_LIVE/);

      let credError: unknown;
      try {
        resolve({
          credentials: {
            'svc-a': { username: 'user@example.test', password: 'password-one-1' },
            svc_a: { username: 'user@example.test', password: 'password-two-2' },
          },
        });
      } catch (caught) {
        credError = caught;
      }
      expect(credError).toMatchObject({ code: 'INVALID_CONFIG' });
      const credMessage = (credError as Error).message;
      expect(credMessage).toBe(
        'credentials "svc-a" and "svc_a" share the override variables E2E_USER_SVC_A_USERNAME and E2E_USER_SVC_A_PASSWORD, so one value set there would replace all of them; rename all but one',
      );
      expect(credMessage).not.toMatch(/password-one-1|password-two-2|user@example\.test/);

      const distinct = resolve(
        {
          credentials: { 'svc-a': { username: 'u', password: 'password-1' }, 'svc-b': { username: 'u', password: 'password-2' } },
          secrets: { 'svc-a': 'secret-value-1', 'stripe.key': 'secret-value-2', 'stripe-key-2': 'secret-value-3' },
        },
        { ...BASE_ENV, E2E_SECRET_STRIPE_KEY: 'rotated-stripe', E2E_USER_SVC_A_PASSWORD: 'rotated-password' } as NodeJS.ProcessEnv,
      );
      expect(distinct.secrets.get('stripe.key')?.value).toBe('rotated-stripe');
      expect(distinct.secrets.get('stripe-key-2')?.value).toBe('secret-value-3');
      expect(distinct.secrets.get('svc-a')?.value).toBe('secret-value-1');
      expect(distinct.allSecrets.get('svc-a.password')?.value).toBe('rotated-password');
      expect(distinct.allSecrets.get('svc-b.password')?.value).toBe('password-2');
    });

    it('refuses a static secret or password under 6 code points (including multi-unit emoji), from config or env', () => {
      expect(() => resolve({ secrets: { pin: '12345' } })).toThrow(
        expect.objectContaining({
          code: 'INVALID_CONFIG',
          message: expect.stringMatching(/secret "pin" must be at least 6 characters \(code points\), not 5; a shorter value cannot be redacted without rewriting unrelated text/),
        }),
      );
      expect(() => resolve({ secrets: { pin: '123456' } })).not.toThrow();
      expect(() => resolve({ secrets: { pin: 'long-enough' } }, { ...BASE_ENV, E2E_SECRET_PIN: '7' } as NodeJS.ProcessEnv)).toThrow(
        /secret "pin" must be at least 6 characters \(code points\), not 1/,
      );
      expect(() => resolve({ credentials: { admin: { username: 'u', password: 'short' } } })).toThrow(
        /credential "admin" password must be at least 6 characters \(code points\), not 5/,
      );
      expect(() =>
        resolve({ credentials: { admin: { username: 'u', password: 'long-enough' } } }, { ...BASE_ENV, E2E_USER_ADMIN_PASSWORD: 'pw' } as NodeJS.ProcessEnv),
      ).toThrow(/credential "admin" password must be at least 6 characters \(code points\), not 2/);
      expect(() => resolve({ secrets: { pin: () => '1' } })).not.toThrow();

      expect('🔐🔐🔐'.length).toBe(6);
      expect(() => resolve({ secrets: { pin: '🔐🔐🔐' } })).toThrow(/secret "pin" must be at least 6 characters \(code points\), not 3/);
      expect(() => resolve({ credentials: { admin: { username: 'u', password: '🔐🔐🔐' } } })).toThrow(
        /credential "admin" password must be at least 6 characters \(code points\), not 3/,
      );
      expect(() => resolve({ secrets: { pin: '🔐🔐🔐🔐🔐🔐' } })).not.toThrow();
    });
  });

  describe('reporters', () => {
    const reporterNames = (reporters: NonNullable<E2EConfig['reporters']>, cli?: readonly BuiltinReporter[]): string[] =>
      resolveConfig({ targets: TARGETS, reporters }, { projectRoot: ROOT, env: BASE_ENV, ...(cli === undefined ? {} : { cli: { reporters: cli } }) }).reporters.map(
        (reporter) => reporter.name,
      );

    it('resolves built-in ids, deduplicates repeats, and rejects unknown ids', () => {
      expect(reporterNames(['junit'])).toEqual(['junit']);
      expect(reporterNames(['list', 'junit'])).toEqual(['list', 'junit']);
      expect(reporterNames(['json', 'markdown'])).toEqual(['json', 'markdown']);
      expect(reporterNames(['junit', 'junit'])).toEqual(['junit']);
      expect(reporterNames(['list', list()])).toEqual(['list']);
      expect(reporterNames(['junit'], ['list', 'list'])).toEqual(['list']);
      const [printer] = resolve({ reporters: ['list'] }).reporters;
      expect(printer?.interactive).toBe(true);
      expect(streamOf(printer!)).toBe('stdout');
      expect(() => resolve({ reporters: ['xunit'] as never })).toThrow(/unknown reporter "xunit"/);
    });

    it('moves the list, dot, or line id beside json to stderr and rejects explicit stdout conflicts', () => {
      for (const id of ['list', 'dot', 'line'] as const) {
        const [view, document] = resolve({ reporters: [id, 'json'] }).reporters;
        expect([view!.name, streamOf(view!), document!.name]).toEqual([id, 'stderr', 'json']);
        expect([view!.interactive, document!.interactive]).toEqual([true, undefined]);
      }
      const cli = resolveConfig({ targets: TARGETS, reporters: ['dot'] }, { projectRoot: ROOT, env: BASE_ENV, cli: { reporters: ['dot', 'json'] } });
      expect(streamOf(cli.reporters[0]!)).toBe('stderr');
      expect(streamOf(resolve({ reporters: [list(), 'json'] }).reporters[0]!)).toBe('stderr');
      expect(streamOf(resolve({ reporters: [line(), 'json'] }).reporters[0]!)).toBe('stderr');
      expect(streamOf(resolve({ reporters: [line({ stream: 'stderr' })] }).reporters[0]!)).toBe('stderr');
      expect(() => resolve({ reporters: [line({ stream: 'stdout' }), 'json'] })).toThrow(/reporters "line" and "json" both print to stdout/);
      const flagged = resolveConfig({ targets: TARGETS, reporters: [dot(), 'junit'] }, { projectRoot: ROOT, env: BASE_ENV, cli: { reporters: ['dot', 'json'] } });
      expect(streamOf(flagged.reporters[0]!)).toBe('stderr');
      expect(() => resolve({ reporters: [list({ stream: 'stdout' }), 'json'] })).toThrow(/reporters "list" and "json" both print to stdout/);
      expect(streamOf(resolve({ reporters: [list({ stream: 'stdout' }), 'junit'] }).reporters[0]!)).toBe('stdout');
    });

    it('refuses a second interactive reporter, built-in or custom, whatever their streams, and allows any number of non-interactive ones', () => {
      expect(() => resolve({ reporters: ['list', 'dot'] })).toThrow('reporters "list" and "dot" are all interactive');
      expect(() => resolve({ reporters: [list({ stream: 'stdout' }), dot({ stream: 'stderr' })] })).toThrow(/reporters "list" and "dot" are all interactive/);
      expect(() => resolve({ reporters: [list(), list({ stream: 'stderr' })] })).toThrow(/reporters "list" and "list" are all interactive/);
      const dots: Reporter = { name: 'dots', interactive: true, onEvent: () => undefined };
      expect(() => resolve({ reporters: [list(), dots] })).toThrow(/reporters "list" and "dots" are all interactive/);
      expect(() => resolve({ reporters: [dots, { ...dots, name: 'bars' }, { ...dots, name: 'pies' }] })).toThrow(/reporters "dots", "bars" and "pies" are all interactive/);
      expect(reporterNames([dots, 'junit'])).toEqual(['junit', 'dots']);
      expect(reporterNames([{ ...dots, interactive: false }, 'list'])).toEqual(['list', 'dots']);
      const live = (name: string): Reporter => ({ name, onEvent: () => undefined, onSummary: () => undefined });
      expect(reporterNames(['list', live('socket'), live('overlay')])).toEqual(['list', 'socket', 'overlay']);
    });

    it('keeps custom reporter objects under --reporter and reuses configured built-in options', () => {
      const upload = { name: 'upload', onRunFinished: async () => undefined };
      expect(reporterNames(['list', upload])).toEqual(['list', 'upload']);
      expect(reporterNames(['list', upload], ['junit'])).toEqual(['junit', 'upload']);
      expect(reporterNames([upload])).toEqual(['upload']);

      const configured = junit({ outputFile: 'reports/junit.xml' });
      const overridden = resolveConfig(
        { targets: TARGETS, reporters: ['list', configured, upload] },
        { projectRoot: ROOT, env: BASE_ENV, cli: { reporters: ['junit', 'markdown'] } },
      );
      expect(overridden.reporters[0]).toBe(configured);
      expect(overridden.reporters.map((reporter) => reporter.name)).toEqual(['junit', 'markdown', 'upload']);
    });

    it('rejects malformed reporter objects and uncalled factories', () => {
      const handler = async () => undefined;
      expect(() => resolve({ reporters: [{ onRunFinished: handler }] as never })).toThrow(/reporters\[0\] must be a built-in id/);
      expect(() => resolve({ reporters: [{ name: '', onRunFinished: handler }] as never })).toThrow(/must be a built-in id/);
      expect(() => resolve({ reporters: [{ name: 'x' }] as never })).toThrow(/must be a built-in id/);
      expect(() => resolve({ reporters: [{ name: 'x', onEvent: 'no' }] as never })).toThrow(/must be a built-in id/);
      expect(() => resolve({ reporters: [{ name: 'x', interactive: 'stdout', onEvent: handler }] as never })).toThrow(/an optional interactive flag/);
      expect(() => resolve({ reporters: [{ name: 'logs', onOutput: handler }] as never })).toThrow(/at least one of onEvent, reportFiles, onRunFinished, and onSummary/);
      expect(() => resolve({ reporters: ['list', junit] as never })).toThrow(/reporters\[1\] is the function junit; call it/);
      expect(reporterNames([{ name: 'json', onRunFinished: handler }], ['list'])).toEqual(['list', 'json']);
    });
  });

  describe('filters', () => {
    const decide = () => ({ exclude: {} });

    it('resolves the list in declaration order, empty when unset, and allows keys of their own', () => {
      expect(resolve({ filters: [] }).filters).toEqual([]);
      const areas = { name: 'areas', filter: decide };
      const jev = { name: 'jev', filter: decide, model: 'typesafe-ai/jev' };
      const odd = { name: 'v1.2_x-y', filter: decide };
      const filters = resolve({ filters: [jev, areas, odd] }).filters;
      expect(filters).toEqual([jev, areas, odd]);
      expect(filters[0]).toBe(jev);
      expect(resolve({ filters: [{ name: 'x'.repeat(256), filter: decide }] }).filters).toHaveLength(1);
    });

    it('refuses non-list filters, uncalled factories, malformed items, and sparse holes', () => {
      for (const value of [{ name: 'areas', filter: decide }, decide, null, 'areas']) {
        expect(() => resolve({ filters: invalid<NonNullable<E2EConfig['filters']>>(value) })).toThrow(
          new ConfigurationError('INVALID_CONFIG', 'filters must be a list of test filters: filters: [{ name, filter(tests, context) }]'),
        );
      }

      function decisionFilter(): TestFilter {
        return { name: 'decision', filter: decide };
      }
      expect(() => resolve({ filters: [{ name: 'areas', filter: decide }, invalid<TestFilter>(decisionFilter)] })).toThrow(
        new ConfigurationError('INVALID_CONFIG', 'filters[1] is the function decisionFilter; call it, such as filters: [decisionFilter({ model })]'),
      );
      expect(() => resolve({ filters: [invalid<TestFilter>(() => ({ exclude: {} }))] })).toThrow(
        new ConfigurationError('INVALID_CONFIG', 'filters[0] is a function; call it, such as filters: [decisionFilter({ model })]'),
      );

      const itemMessage = 'filters[0] must be a TestFilter: { name, filter(tests, context) }';
      for (const value of [{ filter: decide }, { name: 'areas' }, { name: 'areas', filter: 'git diff' }, null]) {
        expect(() => resolve({ filters: [invalid<TestFilter>(value)] })).toThrow(new ConfigurationError('INVALID_CONFIG', itemMessage));
      }

      const gap: TestFilter[] = [];
      gap[0] = { name: 'areas', filter: decide };
      gap[2] = { name: 'jev', filter: decide };
      expect(() => resolve({ filters: gap })).toThrow(
        new ConfigurationError('INVALID_CONFIG', 'filters[1] must be a TestFilter: { name, filter(tests, context) }'),
      );
    });

    it('refuses invalid, overlong, or duplicate filter names', () => {
      for (const name of ['..', '.', 'x y', 'areas!', '', 'é']) {
        expect(() => resolve({ filters: [{ name, filter: decide }] }), name).toThrow(
          new ConfigurationError(
            'INVALID_CONFIG',
            `invalid filter name ${JSON.stringify(name)}: names are ASCII letters, numbers, "_", "-", or ".", and cannot be only dots`,
          ),
        );
      }
      expect(() => resolve({ filters: [{ name: 'x'.repeat(257), filter: decide }] })).toThrow(
        new ConfigurationError('INVALID_CONFIG', `filter name "${'x'.repeat(31)}…" is longer than 256 characters`),
      );
      const jev = { name: 'jev', filter: decide };
      expect(() => resolve({ filters: [jev, { name: 'areas', filter: decide }, { name: 'jev', filter: () => ({ exclude: { a: 'b' } }) }] })).toThrow(
        new ConfigurationError('INVALID_CONFIG', 'filters has two filters named "jev"; the report tells filters apart by name'),
      );
    });
  });

  describe('configDigest', () => {
    it('keeps non-semantic options and live host objects (even cyclic ones) out of the digest', () => {
      const baseline = resolve({}).configDigest;
      const client: Record<string, unknown> = {};
      client['self'] = client;
      const upload = { name: 'upload', client, onRunFinished: async () => undefined };
      const store = { client, put: async () => ({ ref: 'r' }) };
      const filter = { name: 'jev', filter: () => ({ exclude: {} }), client } as TestFilter;

      const decorated = resolveConfig(
        {
          targets: [{ ...WEB, trace: 'on', video: 'on', fullyParallel: true, failOnAppError: true }],
          failOnSkippedFailure: true,
          failOnAppError: true,
          fullyParallel: true,
          telemetry: false,
          ignoreSnapshots: true,
          maxDuration: 900_000,
          expect: { toHaveScreenshot: { threshold: 0, maxDiffPixels: 50, maxDiffPixelRatio: 1, scale: 'device' } },
          snapshotPathTemplate: '__screenshots__/{arg}.png',
          output: 'results',
          trace: 'retain-on-failure',
          video: 'on',
          artifacts: { store },
          filters: [filter],
        },
        { projectRoot: ROOT, env: BASE_ENV, cli: { trace: 'on', video: 'on' } },
      );
      expect(decorated.configDigest).toBe(baseline);
      expect(resolve({ reporters: ['list', upload] }).configDigest).toBe(resolve({ reporters: ['list'] }).configDigest);
    });

    it('replaces secret and credential password values by name', () => {
      const secretA = resolve({ secrets: { key: 'secret-1' } });
      expect(secretA.configDigest).toBe(resolve({ secrets: { key: 'secret-2' } }).configDigest);
      expect(secretA.configDigest).not.toBe(resolve({ secrets: { other: 'secret-1' } }).configDigest);

      const credA = resolve({ credentials: { member: { username: 'u', password: 'secret-1' } } });
      expect(credA.configDigest).toBe(resolve({ credentials: { member: { username: 'u', password: 'secret-2' } } }).configDigest);
      expect(credA.configDigest).not.toBe(resolve({ credentials: { member: { username: 'other', password: 'secret-1' } } }).configDigest);

    });

    it('changes on semantic target, server, engine platform, and model/judge/executor identity changes', () => {
      const declare = (fields: TargetFields, options: ServerFixture = { executable: 'x' }) =>
        resolve({ targets: [declaredTarget(fields)], services: { app: server({ port: 3000, ...options }) } }).configDigest;
      expect(declare({}, { executable: 'x', autoStart: false })).not.toBe(declare({}));
      expect(declare({ appIdentity: 'a' })).not.toBe(declare({ appIdentity: 'b' }));
      expect(declare({ environment: 'staging' })).not.toBe(declare({}));

      const driving = (platform: string) =>
        defineEngine({ name: 'fake', version: '1.0.0', platform, appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([]) }) });
      const platformDigest = (platform: string) => resolve({ targets: [{ name: 'app', engine: driving(platform) }] }).configDigest;
      expect(platformDigest('web')).toBe(platformDigest('web'));
      expect(platformDigest('web')).not.toBe(platformDigest('ios'));

      const client: Record<string, unknown> = {};
      client['self'] = client;
      const instance = (modelId: string) =>
        ({
          specificationVersion: 'v4',
          provider: 'openai',
          modelId,
          client,
          supportedUrls: {},
          doGenerate: () => Promise.reject(new Error('not called')),
          doStream: () => Promise.reject(new Error('not called')),
        }) as never;
      const withJudge = resolve({ agents: { default: { model: instance('actor'), judge: instance('verifier') } } });
      expect(withJudge.configDigest).toBe(resolve({ agents: { default: { model: instance('actor'), judge: instance('verifier') } } }).configDigest);
      expect(withJudge.configDigest).not.toBe(resolve({ agents: { default: { model: instance('actor'), judge: instance('other') } } }).configDigest);

      const brain = () => ({ name: 'brain', runStep: () => Promise.reject(new Error('not called')), model: instance('actor'), judge: instance('verifier') });
      expect(resolve({ agents: { default: { executor: brain() } } }).configDigest).toBe(resolve({ agents: { default: { executor: brain() } } }).configDigest);
    });
  });

  describe('artifacts config', () => {
    const failure = (raw: unknown): { code: string; message: string } => {
      try {
        resolve(raw as Partial<E2EConfig>);
      } catch (error) {
        return error as { code: string; message: string };
      }
      throw new Error('resolved');
    };

    it('accepts an ArtifactStore and rejects unknown keys or invalid store shapes', () => {
      const store = { put: async () => ({ ref: 'x' }) };
      expect(resolve({ artifacts: { store } }).artifactStore).toBe(store);
      const linking = { put: async () => ({ ref: '' }), putLink: async () => ({ ref: '' }) };
      expect(resolve({ artifacts: { store: linking } }).artifactStore).toBe(linking);

      expect(() => resolve({ artifacts: { ttl: 1 } as never })).toThrow(/unknown artifacts config key "ttl"/);
      expect(() => resolve({ artifacts: { store: { upload: true } } as never })).toThrow(/artifacts.store must implement ArtifactStore/);
      expect(() => resolve({ artifacts: { store: { put: async () => ({ ref: '' }), putLink: 'yes' } } as never })).toThrow(
        'artifacts.store must implement ArtifactStore: { put(artifact), putLink?(link) }',
      );
      expect(() => resolve({ artifacts: 'on' as never })).toThrow(/artifacts must be \{ store \}/);
    });

    it('refuses removed kinds and trace/video blocks, naming the replacement option', () => {
      expect(failure({ artifacts: ['screenshot', 'trace'] })).toMatchObject({
        code: 'INVALID_CONFIG',
        message: expect.stringContaining("artifacts no longer lists kinds: write trace: 'on' at the config root instead"),
      });
      const screenshotOnly = failure({ artifacts: { kinds: ['screenshot'] } });
      expect(screenshotOnly.message).toMatch(/^artifacts.kinds was removed: write trace: 'off'/);
      expect(screenshotOnly.message).not.toContain('failure screenshots');
      expect(failure({ artifacts: [] }).message).toContain('failure screenshots are always captured now');
      expect(failure({ artifacts: { kinds: ['trace'] } }).message).toContain('failure screenshots are always captured now');
      expect(failure({ artifacts: { trace: { record: 'retries' } } })).toMatchObject({
        code: 'INVALID_CONFIG',
        message: expect.stringContaining("artifacts.trace was removed: write trace: 'on-all-retries' at the config root"),
      });
      expect(failure({ artifacts: { kinds: ['video'] } }).message).toContain("video is its own option: video: 'on'");
      expect(failure({ artifacts: { kinds: ['screenshot', 'trace'], trace: { record: 'retries' } } as never }).message).toContain(
        "artifacts.kinds and artifacts.trace were removed: write trace: 'on-all-retries'",
      );
      expect(failure({ artifacts: { kinds: ['screenshot'], trace: { record: 'retries' } } as never }).message).toContain("write trace: 'off'");
      expect(failure({ artifacts: { video: { retain: 'on-failure' } } as never }).message).toContain('artifacts.video was removed: video is its own option');
    });

    it('maps legacy trace spellings to their replacement mode everywhere trace is set', () => {
      const cases: [unknown, string][] = [
        [{ record: 'retries' }, "trace { record: 'retries' } is the old spelling of trace: 'on-all-retries'"],
        [{ record: 'all' }, "trace { record: 'all' } is the old spelling of trace: 'on'"],
        ['retries', "trace 'retries' is the old spelling of trace: 'on-all-retries'"],
        ['all', "trace 'all' is the old spelling of trace: 'on'"],
      ];
      for (const [trace, message] of cases) {
        expect(failure({ trace: trace as never })).toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining(message) });
      }
      const unspelled = failure({ trace: {} as never }).message;
      expect(unspelled).toMatch(/^trace must be one of off, on, /);
      expect(unspelled).not.toContain('record');
      expect(failure({ targets: [{ ...WEB, trace: 'retries' as never }] }).message).toContain(
        `target "web" trace 'retries' is the old spelling of trace: 'on-all-retries'`,
      );
      expect(() => resolveConfig({ targets: TARGETS }, { projectRoot: ROOT, env: BASE_ENV, cli: { trace: 'all' as never } })).toThrow(
        "--trace 'all' is the old spelling of --trace on",
      );
      expect(failure({ video: 'all' as never }).message).toBe('video must be one of off, on, retain-on-failure, on-first-retry, on-all-retries, got "all"');
    });
  });

  it.each(['trace', 'video'] as const)('resolves %s precedence (CLI > target > config > default) and validates every layer', (kind) => {
    const web = (mode: string) => ({ ...WEB, [kind]: mode }) as unknown as Target;
    const fallback = kind === 'trace' ? 'retain-on-failure' : 'off';

    expect(resolveConfig({ targets: TARGETS }, { projectRoot: ROOT, env: BASE_ENV }).targets[0]![kind]).toEqual({ mode: fallback, source: 'default' });
    expect(resolveConfig({ targets: TARGETS, [kind]: 'retain-on-failure' }, { projectRoot: ROOT, env: BASE_ENV }).targets[0]![kind]).toEqual({
      mode: 'retain-on-failure',
      source: 'run',
    });
    expect(resolveConfig({ targets: [web('on-all-retries')], [kind]: 'on' }, { projectRoot: ROOT, env: BASE_ENV }).targets[0]![kind]).toEqual({
      mode: 'on-all-retries',
      source: 'target',
    });
    expect(resolveConfig({ targets: [web('off')], [kind]: 'off' }, { projectRoot: ROOT, env: BASE_ENV, cli: { [kind]: 'on' } }).targets[0]![kind]).toEqual({
      mode: 'on',
      source: 'run',
    });
    expect(resolveConfig({ targets: TARGETS, [kind]: 'on' }, { projectRoot: ROOT, env: BASE_ENV, cli: { [kind]: 'off' } }).targets[0]![kind]).toEqual({
      mode: 'off',
      source: 'run',
    });

    const modes = 'off, on, retain-on-failure, on-first-retry, on-all-retries';
    expect(() => resolveConfig({ targets: TARGETS, [kind]: true } as never, { projectRoot: ROOT, env: BASE_ENV })).toThrow(`${kind} must be one of ${modes}, got true`);
    expect(() => resolveConfig({ targets: [web('sometimes')] } as never, { projectRoot: ROOT, env: BASE_ENV })).toThrow(`target "web" ${kind} must be one of ${modes}`);
    expect(() => resolveConfig({ targets: [web('retain_on_failure')] } as never, { projectRoot: ROOT, env: BASE_ENV, cli: { [kind]: 'on' } })).toThrow(
      `target "web" ${kind} must be one of`,
    );
    expect(() => resolveConfig({ targets: TARGETS }, { projectRoot: ROOT, env: BASE_ENV, cli: { [kind]: 'every' as never } })).toThrow(`--${kind} must be one of`);
  });

  describe('output', () => {
    const refusal = (raw: Partial<E2EConfig>, cli: { output?: string } = {}): string => {
      try {
        resolveConfig({ targets: TARGETS, ...raw }, { projectRoot: ROOT, env: BASE_ENV, cli });
      } catch (error) {
        expect(error).toMatchObject({ code: 'INVALID_CONFIG' });
        return (error as Error).message;
      }
      throw new Error('resolved');
    };

    it('resolves from project root with --output precedence and accepts ..-prefixed or sibling directories', () => {
      expect(resolve({ output: 'results/e2e' }).output).toBe(path.join(ROOT, 'results', 'e2e'));
      expect(resolveConfig({ targets: TARGETS, output: 'results' }, { projectRoot: ROOT, env: BASE_ENV, cli: { output: 'out' } }).output).toBe(
        path.join(ROOT, 'out'),
      );
      expect(resolve({ output: '..reports' }).output).toBe(path.join(ROOT, '..reports'));
      expect(resolve({ output: 'out/...e2e' }).output).toBe(path.join(ROOT, 'out', '...e2e'));
      expect(resolve({ output: 'results', tests: ['tests/**/*.e2e.ts', '!results/**'] }).output).toBe(path.join(ROOT, 'results'));
      expect(resolve({ output: 'results', tests: '**/*.e2e.ts' }).output).toBe(path.join(ROOT, 'results'));
      expect(resolve({ output: 'out', cache: { dir: 'out/replays' } }).cache.dir).toBe(path.join(ROOT, 'out', 'replays'));
    });

    it('refuses directories the run cannot own, including conflicts with root, cache, and test globs', () => {
      expect(refusal({ output: '' })).toBe('output must be a non-empty path relative to the project root, got ""');
      expect(refusal({ output: 5 as never })).toContain('output must be a non-empty path');
      expect(refusal({ output: '.' })).toContain('output "." is the project root');
      expect(refusal({}, { output: './' })).toContain('--output "./" is the project root');
      expect(refusal({ output: '../elsewhere' })).toContain(`output "../elsewhere" is outside the project root ${ROOT}`);
      expect(refusal({ output: '/tmp/e2e-results' })).toContain('is outside the project root');
      expect(refusal({ output: '.e2e/cache' })).toContain('is the cache directory .e2e/cache or inside it');
      expect(refusal({ output: 'store/results', cache: { dir: 'store' } })).toContain('is the cache directory store or inside it');
      expect(refusal({ output: '.cache/..results', cache: { dir: '.cache' } })).toContain('is the cache directory .cache or inside it');
      expect(refusal({ output: 'out', cache: { dir: 'out/results/cache' } })).toContain('would hold cache.dir out/results/cache under results/');
      expect(refusal({ cache: { dir: '.e2e/results/..cache' } })).toContain('would hold cache.dir .e2e/results/..cache under results/');
      expect(refusal({ output: 'tests' })).toContain('holds tests, where the tests glob "tests/**/*.e2e.ts" finds test files');
      expect(refusal({ output: 'e2e', tests: ['e2e/smoke/**/*.e2e.ts'] })).toContain('holds e2e/smoke');
      expect(refusal({ output: 'e2e', tests: 'e2e/login.e2e.ts' })).toContain('holds e2e,');
      expect(() => resolve({ output: 'api', targets: [{ ...WEB, tests: 'api/**/*.e2e.ts' }] })).toThrow('holds api, where the tests glob "api/**/*.e2e.ts" finds test files');
      expect(() => resolve({ output: 'out', tests: 'out/results/**/*.e2e.ts', targets: [{ ...WEB, tests: 'live/*.e2e.ts' }] })).toThrow('holds out/results, where the tests glob "out/results/**/*.e2e.ts" finds test files');
      for (const tests of [{}, { tests: 'tests/**/*.e2e.ts' }]) {
        expect(() => resolve({ ...tests, output: 'tests', targets: [{ ...WEB, tests: 'live/**/*.e2e.ts' }] })).toThrow(
          'holds tests, where the tests glob "tests/**/*.e2e.ts" finds test files',
        );
      }
      expect(refusal({ output: 'out', tests: 'out/..specs/**/*.e2e.ts' })).toContain('holds out/..specs');
      expect(refusal({ cache: { dir: '.e2e' } })).toBe(
        'output ".e2e" (the default) is the cache directory .e2e or inside it; keep results and the replay cache apart',
      );
      expect(refusal({ tests: '.e2e/**/*.e2e.ts' })).toContain('output ".e2e" (the default) holds .e2e,');
    });

    it('compares paths through symlinks, so one directory spelled two ways is one directory', () => {
      const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-output-')));
      const real = path.join(base, 'real');
      const link = path.join(base, 'link');
      fs.mkdirSync(real);
      fs.symlinkSync(real, link);
      try {
        const flagged = resolveConfig({ targets: TARGETS }, { projectRoot: real, env: BASE_ENV, cli: { output: path.join(link, 'out') } });
        expect(flagged.output).toBe(path.join(link, 'out'));
        expect(resolveConfig({ targets: TARGETS }, { projectRoot: link, env: BASE_ENV, cli: { output: path.join(real, 'out') } }).output).toBe(
          path.join(real, 'out'),
        );
        expect(() =>
          resolveConfig({ targets: TARGETS, cache: { dir: path.join(link, '.e2e', 'results', 'cache') } }, { projectRoot: real, env: BASE_ENV }),
        ).toThrow('output ".e2e" (the default) would hold cache.dir .e2e/results/cache under results/');
        expect(() => resolveConfig({ targets: TARGETS }, { projectRoot: real, env: BASE_ENV, cli: { output: link } })).toThrow(
          `--output ${JSON.stringify(link)} is the project root`,
        );
        fs.symlinkSync(path.join(base, 'elsewhere', 'results'), path.join(real, 'dangling'));
        for (const output of ['dangling', 'dangling/nested']) {
          expect(() => resolveConfig({ targets: TARGETS }, { projectRoot: real, env: BASE_ENV, cli: { output } })).toThrow(
            `--output ${JSON.stringify(output)} is outside the project root ${real}`,
          );
        }
        fs.symlinkSync('later', path.join(real, 'pending'));
        expect(resolveConfig({ targets: TARGETS }, { projectRoot: real, env: BASE_ENV, cli: { output: 'pending' } }).output).toBe(
          path.join(real, 'pending'),
        );
        fs.symlinkSync('.e2e/cache', path.join(real, 'into-cache'));
        expect(() => resolveConfig({ targets: TARGETS }, { projectRoot: real, env: BASE_ENV, cli: { output: 'into-cache' } })).toThrow(
          '--output "into-cache" is the cache directory .e2e/cache or inside it',
        );
        fs.mkdirSync(path.join(real, 'specs', 'sessions'), { recursive: true });
        fs.writeFileSync(path.join(real, 'specs', 'sessions', 'login.e2e.ts'), '');
        fs.symlinkSync('specs', path.join(real, 'out'));
        const options = { projectRoot: real, env: BASE_ENV, cli: { output: 'out' } };
        const tests = '*/sessions/*.e2e.ts';
        expect(() => resolveConfig({ targets: TARGETS, tests }, options)).toThrow('specs/sessions/login.e2e.ts');
        expect(resolveConfig({ targets: TARGETS, tests: [tests, '!specs/sessions/**'] }, options).output).toBe(path.join(real, 'out'));

        const raw = { targets: TARGETS, cache: { dir: path.join(base, 'cache') } };
        const runner = resolveConfig(raw, options);
        fs.symlinkSync(real, path.join(real, 'specs', 'results'));
        expect(() => resolveConfig(raw, options)).toThrow('results/ pointing to the project root');
        expect(() => resolveProjectConfig(raw, { ...options, runnerOutput: runner.output })).toThrow('results/ pointing to the project root');
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    });

    it('refuses an output that is a file, or under one, at load', () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-output-')));
      fs.writeFileSync(path.join(root, 'results.txt'), 'not a directory');
      try {
        const at = (output: string) => () => resolveConfig({ targets: TARGETS }, { projectRoot: root, env: BASE_ENV, cli: { output } });
        expect(at('results.txt')).toThrow('--output "results.txt" is a file; name a directory, which the run creates when it is missing');
        expect(at('results.txt/e2e')).toThrow('--output "results.txt/e2e" is under the file results.txt;');
        expect(at('fresh/e2e')().output).toBe(path.join(root, 'fresh', 'e2e'));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe('discoverConfig', () => {
  function inTree(files: readonly string[], body: (root: string) => void): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-discover-'));
    try {
      for (const file of files) {
        const target = path.join(root, file);
        if (file.endsWith('/')) fs.mkdirSync(target, { recursive: true });
        else {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, '');
        }
      }
      body(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it('walks up from cwd to the nearest config and stops at the repository root', () => {
    inTree(['repo/.git/', 'repo/e2e.config.ts', 'repo/apps/web/e2e.config.mts', 'repo/apps/web/src/'], (root) => {
      expect(discoverConfig(path.join(root, 'repo/apps/web/src'))).toEqual({
        configPath: path.join(root, 'repo/apps/web/e2e.config.mts'),
        projectRoot: path.join(root, 'repo/apps/web'),
      });
      expect(discoverConfig(path.join(root, 'repo/apps'))).toEqual({
        configPath: path.join(root, 'repo/e2e.config.ts'),
        projectRoot: path.join(root, 'repo'),
      });
    });

    inTree(['e2e.config.ts', 'repo/.git', 'repo/a/b/'], (root) => {
      const cwd = path.join(root, 'repo/a/b');
      expect(discoverConfig(cwd)).toEqual({ configPath: undefined, projectRoot: cwd });
    });
  });

  it('discovers JavaScript configs and prefers TypeScript over emitted JavaScript', () => {
    inTree(['.git/', 'e2e.config.js', 'web/e2e.config.mjs'], (root) => {
      expect(discoverConfig(root).configPath).toBe(path.join(root, 'e2e.config.js'));
      expect(discoverConfig(path.join(root, 'web')).configPath).toBe(path.join(root, 'web/e2e.config.mjs'));
    });

    inTree(['.git/', 'e2e.config.ts', 'e2e.config.js'], (root) => {
      expect(discoverConfig(root).configPath).toBe(path.join(root, 'e2e.config.ts'));
    });
  });

  it('refuses two spellings side by side, and an explicit path that does not exist', () => {
    inTree(['.git/', 'e2e.config.ts', 'e2e.config.mts', 'custom/my.config.ts'], (root) => {
      expect(() => discoverConfig(root)).toThrow(expect.objectContaining({ code: 'CONFIG_AMBIGUOUS' }));
    });
    inTree(['.git/', 'e2e.config.js', 'e2e.config.mjs', 'custom/my.config.ts'], (root) => {
      expect(() => discoverConfig(root)).toThrow(
        expect.objectContaining({ code: 'CONFIG_AMBIGUOUS', message: expect.stringContaining('e2e.config.js and e2e.config.mjs') }),
      );
      expect(discoverConfig(root, 'custom/my.config.ts')).toEqual({
        configPath: path.join(root, 'custom/my.config.ts'),
        projectRoot: path.join(root, 'custom'),
      });
      expect(() => discoverConfig(path.join(root, 'custom'), 'custom/my.config.ts')).toThrow(
        expect.objectContaining({
          code: 'CONFIG_NOT_FOUND',
          message: `config file not found: ${path.join(root, 'custom/custom/my.config.ts')} (custom/my.config.ts resolved against the working directory ${path.join(root, 'custom')}); pass an absolute path, or a path relative to that directory`,
        }),
      );
      expect(() => discoverConfig(root, path.join(root, 'missing.config.ts'))).toThrow(
        expect.objectContaining({ code: 'CONFIG_NOT_FOUND', message: `config file not found: ${path.join(root, 'missing.config.ts')}` }),
      );
    });
    inTree(['.git/', 'e2e.config.json'], (root) => {
      expect(missingConfigError(root)).toMatchObject({
        code: 'CONFIG_NOT_FOUND',
        message: expect.stringContaining('found e2e.config.json, but only e2e.config.ts, e2e.config.mts, e2e.config.js, or e2e.config.mjs is loaded: replace it with e2e.config.ts'),
      });
    });
    inTree(['.git/', 'apps/web/e2e.config.ts'], (root) => {
      expect(missingConfigError(root)).toMatchObject({
        code: 'CONFIG_NOT_FOUND',
        message: expect.stringContaining('found apps/web/e2e.config.ts: run from apps/web, or pass --config apps/web/e2e.config.ts'),
      });
      const mcp = sessionHints('mcp');
      expect(missingConfigError(root, mcp.missingConfigHint, mcp.nestedConfigHint)).toMatchObject({
        code: 'CONFIG_NOT_FOUND',
        message: expect.stringContaining('found apps/web/e2e.config.ts: pass config: "apps/web/e2e.config.ts" to open_session'),
      });
      const cliSession = sessionHints('cli');
      expect(missingConfigError(root, cliSession.missingConfigHint, cliSession.nestedConfigHint)).toMatchObject({
        code: 'CONFIG_NOT_FOUND',
        message: expect.stringContaining('found apps/web/e2e.config.ts: run from apps/web, or pass --config apps/web/e2e.config.ts to e2e session open'),
      });
    });
    inTree(['.git/', 'apps/client(web)/e2e.config.ts'], (root) => {
      const quoted = (value: string) => (os.platform() === 'win32' ? `"${value}"` : `'${value}'`);
      expect(missingConfigError(root)).toMatchObject({
        code: 'CONFIG_NOT_FOUND',
        message: expect.stringContaining(
          `found apps/client(web)/e2e.config.ts: run from ${quoted('apps/client(web)')}, or pass --config ${quoted('apps/client(web)/e2e.config.ts')}`,
        ),
      });
    });
  });
});

describe('services and target needs', () => {
  const needing = (needs?: Readonly<Record<string, unknown>>) => ({
    ...(needs && { needs }),
    async *start() {
      yield {};
    },
  });

  it('orders services after their dependencies and otherwise by key order, dropping undefined entries', () => {
    const backend = { autoStart: false, async *start() { yield {}; } };
    const seed = { needs: { backend }, async *start() { yield {}; } };
    const mailbox = { async *start() { yield {}; } };

    const { services } = resolve({ services: { disabled: undefined, seed, mailbox, backend } });

    expect(services.map(({ name, needs }) => ({ name, needs }))).toEqual([
      { name: 'mailbox', needs: [] },
      { name: 'backend', needs: [] },
      { name: 'seed', needs: ['backend'] },
    ]);
  });

  it('rejects {port} placeholders in server args and env, pointing at the function forms', () => {
    expect(() => server({ executable: 'node', port: 3000, args: ['s.js', '{port}'] })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('args: ({ port }) =>') }),
    );
    expect(() => server({ executable: 'node', port: 3000, env: { PORT: '{port}' } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('{port}') }));
  });

  it('changes the config digest when service declaration order or needs change', () => {
    const first = server({ executable: 'node', args: ['a.js'], port: 4100 });
    const second = server({ executable: 'node', args: ['b.js'], port: 4101 });
    const withNeed = server({ executable: 'node', args: ['b.js'], port: 4101, needs: { first } });

    expect(resolve({ services: { first, second } }).configDigest).not.toBe(resolve({ services: { second, first } }).configDigest);
    expect(resolve({ services: { first, second } }).configDigest).not.toBe(resolve({ services: { first, second: withNeed } }).configDigest);
  });

  it.each([
    { services: [], message: 'services must be a plain object keyed by name, like services: { frontend: server({ ... }) }' },
    { services: { email: {} }, message: 'services.email must be a service from server({ executable, args: ({ port }) => [...] }) or defineService({ async *start() { ... } })' },
    { services: { email: { ...needing(), stop: () => undefined } }, message: 'services.email has unknown key "stop"' },
    { services: { email: { ...needing(), autoStart: 'no' } }, message: 'services.email.autoStart must be a boolean, got "no"' },
    { services: { seed: { ...needing(), needs: ['backend'] } }, message: 'services.seed.needs must be an object of services, like needs: { backend }, got an array' },
    { services: { email: { ...needing(), startupTimeout: '2m' } }, message: 'services.email.startupTimeout must be a positive safe integer of milliseconds, got "2m"' },
    { services: { email: { ...needing(), shutdownTimeout: 0 } }, message: 'services.email.shutdownTimeout must be a positive safe integer of milliseconds, got 0' },
  ])('refuses malformed services: $message', ({ services, message }) => {
    expect(() => resolve(invalid({ services }))).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining(message) }));
  });

  it.each([
    {
      label: 'a service needs a copy of a service',
      services: () => {
        const backend = needing();
        return { backend, seed: needing({ backend: { ...backend } }) };
      },
      message: 'service "seed" needs "backend", which isn\'t the object services.backend has. Services are matched by object identity, so a copy like { ...backend } doesn\'t match. Pass the object services has',
    },
    {
      label: 'a service needs a service under another key',
      services: () => {
        const backend = needing();
        return { backend, seed: needing({ api: backend }) };
      },
      message: 'service "seed" needs services.backend under the key "api". Use the name it has in services: needs: { backend }',
    },
    {
      label: 'a service needs a service services does not have',
      services: () => ({ seed: needing({ backend: needing() }) }),
      message: 'service "seed" needs "backend", which isn\'t a service in services. Add it to services, like services: { backend }',
    },
    {
      label: 'a service needs a service set to undefined',
      services: () => ({ disabled: undefined, seed: needing({ disabled: needing() }) }),
      message: 'service "seed" needs "disabled", but services.disabled is undefined, so it starts nothing',
    },
    {
      label: 'a service needs a value that is not a service',
      services: () => ({ backend: needing(), seed: needing({ backend: 'http://backend.test' }) }),
      message: 'service "seed" needs.backend must be a service from defineService or server(), got "http://backend.test"',
    },
    {
      label: 'one service is registered under two names',
      services: () => {
        const backend = needing();
        return { backend, api: backend };
      },
      message: 'services.backend and services.api are the same service object. Register it under one name, or call defineService again for a second service',
    },
    {
      label: 'services need each other',
      services: () => {
        const backend = needing();
        const seed = needing({ backend });
        Object.assign(backend, { needs: { seed } });
        return { mailbox: needing(), backend, seed };
      },
      message: 'services need each other in a cycle: backend -> seed -> backend. Remove one of these needs',
    },
    {
      label: 'a service needs itself',
      services: () => {
        const backend = needing();
        Object.assign(backend, { needs: { backend } });
        return { backend };
      },
      message: 'services need each other in a cycle: backend -> backend. Remove one of these needs',
    },
    {
      label: 'a service needs a service in a cycle it is not part of',
      services: () => {
        const backend = needing();
        const seed = needing({ backend });
        Object.assign(backend, { needs: { seed } });
        return { report: needing({ seed }), backend, seed };
      },
      message: 'services need each other in a cycle: seed -> backend -> seed. Remove one of these needs',
    },
  ])('refuses service dependency graph where $label', ({ services, message }) => {
    expect(() => resolve(invalid({ services: services() }))).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message }));
  });

  it('resolves target needs in listed order and rejects invalid target needs', () => {
    const email = { autoStart: false, async *start() { yield {}; } };
    const payments = { async *start() { yield {}; } };

    const config = resolve({
      services: { email, payments },
      targets: [
        { name: 'web', engine: stubEngine('web'), needs: { payments, email } },
        { name: 'ios', engine: stubEngine('ios') },
        { name: 'android', engine: stubEngine('android'), needs: {} },
      ],
    });
    expect(config.targets.map((target) => target.needs)).toEqual([['payments', 'email'], [], []]);

    expect(() => resolve(invalid({ services: { email }, targets: [{ ...WEB, needs: 'email' }] }))).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'target "web" needs must be an object of services, like needs: { email }, got "email"' }),
    );
    expect(() => resolve(invalid({ targets: [{ engine: stubEngine('web'), needs: 1 }] }))).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'targets[0] needs must be an object of services, like needs: { email }, got 1' }),
    );
    expect(() => resolve({ targets: [{ engine: stubEngine('web'), needs: { email } }] })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('target "web" needs "email", which isn\'t a service in services') }),
    );
  });
});
