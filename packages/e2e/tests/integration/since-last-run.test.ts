import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Report1Document } from '../../src/report/build.ts';
import type { RunOptions } from '../../src/run/runner.ts';
import type { E2EConfig, TestFilter, TestFilterCandidate } from '../../src/run-types.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineFailure } from '../helpers/engine-runtime.ts';
import { commitFiles, initRepo, runGit } from '../helpers/git-repo.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, listExisting, runExisting, runExistingWithConfigFile, type FixtureProject } from '../helpers/run-project.ts';

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const runnerModule = new URL('../../dist/runner.js', import.meta.url).href;
const publicRunner = (await import(runnerModule)) as typeof import('../../src/runner.ts');
const projects: FixtureProject[] = [];

afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
});

const LOCAL_ENV: NodeJS.ProcessEnv = { ...process.env, CI: '', GITHUB_ACTIONS: '' };

function testFile(title: string, body = ''): string {
  return `import { test } from 'e2e';\ntest(${JSON.stringify(title)}, async () => {${body}});\n`;
}

const THREE_TESTS = {
  'tests/alpha.e2e.ts': testFile('alpha'),
  'tests/beta.e2e.ts': testFile('beta'),
  'tests/gamma.e2e.ts': testFile('gamma'),
} as const;

function fixture(files: Readonly<Record<string, string>> = THREE_TESTS): FixtureProject {
  const created = createProject(files);
  projects.push(created);
  initRepo(created.dir);
  commitFiles(created.dir, { 'src/app.ts': 'export const version = 1;\n' }, 'base');
  return created;
}

function titleOf(test: TestFilterCandidate): string {
  return test.titlePath.at(-1)!;
}

function leaveOutAll(name = 'areas') {
  const calls: string[][] = [];
  const filter: TestFilter = {
    name,
    filter: (tests) => {
      calls.push(tests.map(titleOf));
      return { exclude: Object.fromEntries(tests.map((test) => [test.id, 'the diff misses it'])) };
    },
  };
  return { filter, calls };
}

async function run(project: FixtureProject, config: Partial<E2EConfig> = {}, runOptions: Partial<RunOptions> = {}) {
  const notices: string[] = [];
  const outcome = await runExisting(project, {
    config,
    runOptions: {
      env: LOCAL_ENV,
      sinceLastRun: true,
      onEvent: (event) => {
        if (event.type === 'notice' && event.target === 'filter') notices.push(event.message);
      },
      ...runOptions,
    },
  });
  return { outcome, notices, report: outcome.report as Report1Document };
}

function executed(report: Report1Document): string[] {
  return report.run.results
    .filter((result) => result.kind === 'test' && result.selected)
    .map((result) => result.titlePath.at(-1)!)
    .toSorted();
}

interface RecordDocument {
  readonly schemaVersion: string;
  readonly settled: Record<string, { readonly testId: string; readonly tree: string }>;
}

function readRecord(project: FixtureProject): RecordDocument {
  return JSON.parse(readFileSync(path.join(project.dir, '.e2e', 'since-last-run.json'), 'utf8')) as RecordDocument;
}

function recordOf(project: FixtureProject, ...reports: readonly Report1Document[]): Record<string, string> {
  const record = readRecord(project);
  expect(record.schemaVersion).toBe('since-last-run-1');
  const titles = new Map(reports.flatMap((report) => report.run.results.map((result) => [result.testId, result.titlePath.at(-1)!] as const)));
  return Object.fromEntries(Object.values(record.settled).map(({ testId, tree }) => [titles.get(testId) ?? testId, tree] as const).toSorted(([a], [b]) => a.localeCompare(b)));
}

function treeOf(record: Record<string, string>): string {
  const trees = [...new Set(Object.values(record))];
  expect(trees).toHaveLength(1);
  return trees[0]!;
}

function edit(project: FixtureProject, file: string, content: string): void {
  writeFileSync(path.join(project.dir, file), content);
}

const CLI_CONFIG = `import type { E2EConfig } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';

export default {
  tests: 'tests/**/*.e2e.ts',
  targets: [{ name: 'fake', engine: createFakeEngine({ storage: true }).engine }],
  workers: 1,
  cache: 'off',
} satisfies E2EConfig;
`;

function cli(project: FixtureProject, args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd: project.dir, env: { ...LOCAL_ENV, NO_COLOR: '1', ...env }, encoding: 'utf8', timeout: 60_000 });
  expect(result.error).toBeUndefined();
  return { exitCode: result.status, output: result.stdout + result.stderr };
}

describe('--since-last-run', () => {
  it('runs every test and records the working tree first, then runs nothing until a file changes, and never asks a configured filter', async () => {
    const project = fixture();
    const { filter, calls } = leaveOutAll();
    const first = await run(project, { filters: [filter] });
    expect(first.report.run.errors).toEqual([]);
    expect(first.outcome.exitCode).toBe(0);
    expect(executed(first.report)).toEqual(['alpha', 'beta', 'gamma']);
    expect(first.notices).toEqual(['--since-last-run: no run has recorded the working tree yet, so every test runs']);
    const recorded = recordOf(project, first.report);
    expect(Object.keys(recorded)).toEqual(['alpha', 'beta', 'gamma']);
    const tree = treeOf(recorded);
    expect(runGit(project.dir, 'ls-tree', '-r', '--name-only', tree).split('\n')).toEqual(['file.txt', 'src/app.ts', 'tests/alpha.e2e.ts', 'tests/beta.e2e.ts', 'tests/gamma.e2e.ts']);
    expect(runGit(project.dir, 'status', '--porcelain')).toBe('?? .e2e/');

    const second = await run(project, { filters: [filter] });
    expect(second.report.run.errors).toEqual([]);
    expect(second.outcome.exitCode).toBe(0);
    expect(executed(second.report)).toEqual([]);
    expect(second.notices).toEqual(['left out all 3 tests']);
    expect(second.report.run.filters).toEqual([{ name: 'since-last-run', candidates: 3, excluded: 3 }]);
    expect(second.report.run.results.map((result) => result.skip)).toEqual(
      Array.from({ length: 3 }, () => ({ cause: 'filtered', filter: 'since-last-run', reason: 'no file changed since the test last passed' })),
    );
    assertValidReport(second.report);
    expect(recordOf(project, first.report)).toEqual(recorded);

    edit(project, 'src/new.ts', 'export const added = true;\n');
    const third = await run(project, { filters: [filter] });
    expect(executed(third.report)).toEqual(['alpha', 'beta', 'gamma']);
    expect(third.notices).toEqual(['--since-last-run: no selected test has passed against the working tree as it is, so they all run']);
    expect(treeOf(recordOf(project, first.report))).not.toBe(tree);
    expect(executed((await run(project, { filters: [filter] })).report)).toEqual([]);

    for (const { report } of [first, second, third]) expect(report.run.changes).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('keeps the passes of a run that ignores the screenshots apart from those of a run that compares them', async () => {
    const project = fixture();
    const ignoring = { ignoreSnapshots: true };
    expect(executed((await run(project, {}, ignoring)).report)).toEqual(['alpha', 'beta', 'gamma']);
    expect(executed((await run(project, {}, ignoring)).report)).toEqual([]);

    const compared = await run(project);
    expect(compared.notices).toEqual([expect.stringContaining("the last run's record is of another config")]);
    expect(executed(compared.report)).toEqual(['alpha', 'beta', 'gamma']);
    expect(executed((await run(project)).report)).toEqual([]);
  });

  it('runs every test again once failOnAppError turns on for its target, though a run with it off passed them', async () => {
    const project = fixture();
    const target = (failOnAppError?: boolean) => ({ targets: [{ name: 'fake', engine: createFakeEngine({ errors: true }).engine, ...(failOnAppError === undefined ? {} : { failOnAppError }) }] });
    expect(executed((await run(project, target())).report)).toEqual(['alpha', 'beta', 'gamma']);
    expect(executed((await run(project, target(false))).report)).toEqual([]);

    const failing = await run(project, target(true));
    expect(failing.notices).toEqual([expect.stringContaining("the last run's record is of another config")]);
    expect(executed(failing.report)).toEqual(['alpha', 'beta', 'gamma']);
    expect(executed((await run(project, target(true))).report)).toEqual([]);
    expect(executed((await run(project, { ...target(), failOnAppError: true })).report)).toEqual([]);
  });

  it('runs a test that did not pass again, alone while nothing changes, until it passes', async () => {
    const project = fixture({ ...THREE_TESTS, 'tests/gamma.e2e.ts': testFile('gamma', " throw new Error('gamma broke'); ") });
    const first = await run(project);
    expect(first.outcome.exitCode).toBe(1);
    expect(Object.keys(recordOf(project, first.report))).toEqual(['alpha', 'beta']);

    const second = await run(project);
    expect(second.outcome.exitCode).toBe(1);
    expect(executed(second.report)).toEqual(['gamma']);
    expect(second.notices).toEqual(['kept 1 of 3 tests, left out 2']);
    expect(second.report.run.filters).toEqual([{ name: 'since-last-run', candidates: 3, excluded: 2 }]);
    assertValidReport(second.report);

    edit(project, 'tests/gamma.e2e.ts', testFile('gamma'));
    const third = await run(project);
    expect(third.outcome.exitCode).toBe(0);
    expect(executed(third.report)).toEqual(['alpha', 'beta', 'gamma']);
    treeOf(recordOf(project, first.report));
    expect(executed((await run(project)).report)).toEqual([]);
  });

  it('keeps the tree of a test a narrowed run leaves out, so the next run still runs it', async () => {
    const project = fixture();
    const first = await run(project);
    const before = treeOf(recordOf(project, first.report));

    edit(project, 'src/app.ts', 'export const version = 2;\n');
    const narrowed = await run(project, {}, { grep: [/alpha/u] });
    expect(executed(narrowed.report)).toEqual(['alpha']);
    const after = recordOf(project, first.report);
    expect(after).toEqual({ alpha: expect.not.stringMatching(before), beta: before, gamma: before });

    const full = await run(project);
    expect(executed(full.report)).toEqual(['beta', 'gamma']);
    expect(full.report.run.filters).toEqual([{ name: 'since-last-run', candidates: 3, excluded: 1 }]);
    treeOf(recordOf(project, first.report));
  });

  it('runs a test again once a fix it passed on is reverted, though the working tree is the one the rest passed against', async () => {
    const broken = testFile('gamma', " throw new Error('gamma broke'); ");
    const project = fixture({ ...THREE_TESTS, 'tests/gamma.e2e.ts': broken });
    await run(project);
    edit(project, 'tests/gamma.e2e.ts', testFile('gamma'));
    const fixed = await run(project, {}, { grep: [/gamma/u] });
    expect(executed(fixed.report)).toEqual(['gamma']);
    expect(fixed.outcome.exitCode).toBe(0);

    edit(project, 'tests/gamma.e2e.ts', broken);
    const reverted = await run(project);
    expect(executed(reverted.report)).toEqual(['gamma']);
    expect(reverted.outcome.exitCode).toBe(1);
    expect(reverted.notices).toEqual(['kept 1 of 3 tests, left out 2']);
  });

  it('drops a deleted test from the record and settles a new one', async () => {
    const project = fixture();
    const first = await run(project);
    rmSync(path.join(project.dir, 'tests', 'gamma.e2e.ts'));
    edit(project, 'tests/delta.e2e.ts', testFile('delta'));
    const second = await run(project);
    expect(executed(second.report)).toEqual(['alpha', 'beta', 'delta']);
    const settled = recordOf(project, first.report, second.report);
    expect(Object.keys(settled)).toEqual(['alpha', 'beta', 'delta']);
    treeOf(settled);
  });

  it('settles no test a repeat failed, and runs a serial group whole for the member that failed', async () => {
    const flaky = "import { test } from 'e2e';\nlet runs = 0;\ntest('alpha', async () => { runs += 1; if (runs === 2) throw new Error('second repeat broke'); });\n";
    const serial = "import { test } from 'e2e';\ntest.describe('flow', { serial: true }, () => {\n  test('first', async () => {});\n  test('second', async () => { throw new Error('second broke'); });\n});\n";
    const project = fixture({ 'tests/alpha.e2e.ts': flaky, 'tests/beta.e2e.ts': testFile('beta'), 'tests/flow.e2e.ts': serial });
    const first = await run(project, {}, { repeatEach: 2 });
    expect(first.outcome.exitCode).toBe(1);
    expect(recordOf(project, first.report)).toEqual({ beta: expect.any(String), first: expect.any(String) });

    const second = await run(project);
    expect(executed(second.report)).toEqual(['alpha', 'first', 'second']);
  });

  it('runs what --last-failed selects whatever has passed since, and settles what it ran', async () => {
    const project = fixture({ ...THREE_TESTS, 'tests/gamma.e2e.ts': testFile('gamma', " throw new Error('gamma broke'); ") });
    const first = await run(project);
    const before = recordOf(project, first.report);
    edit(project, 'tests/gamma.e2e.ts', testFile('gamma'));
    const rerun = await run(project, {}, { lastFailed: true });
    expect(executed(rerun.report)).toEqual(['gamma']);
    expect(rerun.notices).toEqual(['--last-failed: the tests the last run owes run, whatever has passed since']);
    const after = recordOf(project, first.report);
    expect(after).toEqual({ ...before, gamma: expect.any(String) });
    expect(after['gamma']).not.toBe(before['alpha']);

    expect(executed((await run(project)).report)).toEqual(['alpha', 'beta']);
  });

  it('starts over when the record is not one, and runs a test whose tree is not the working tree, one git never held too', async () => {
    const project = fixture();
    const first = await run(project);
    const file = path.join(project.dir, '.e2e', 'since-last-run.json');
    const record = readRecord(project);
    const [gone] = Object.keys(record.settled);
    writeFileSync(file, JSON.stringify({ ...record, settled: { ...record.settled, [gone!]: { ...record.settled[gone!]!, tree: 'a'.repeat(40) } } }));
    const second = await run(project);
    expect(executed(second.report)).toHaveLength(1);
    expect(second.notices).toEqual(['kept 1 of 3 tests, left out 2']);
    treeOf(recordOf(project, first.report));

    writeFileSync(file, '{');
    const corrupt = await run(project);
    expect(executed(corrupt.report)).toEqual(['alpha', 'beta', 'gamma']);
    expect(corrupt.notices).toEqual(["--since-last-run: the last run's record is not a since-last-run-1 document, so every test runs"]);
  });

  it('still fails once nothing changed, when the run failed for the afterAll of a setup whose test and consumer passed', async () => {
    const setup = (hook: string) => `import { test } from 'e2e';\ntest.setup('seed', { sessions: ['seeded'] }, async ({ session }) => { await session.save('seeded'); });\ntest.afterAll(async () => {${hook}});\n`;
    const consumer = "import { test } from 'e2e';\ntest('consumer', { session: 'seeded' }, async () => {});\n";
    const project = fixture({ 'tests/auth.setup.e2e.ts': setup(" throw new Error('teardown broke'); "), 'tests/consumer.e2e.ts': consumer, 'tests/alpha.e2e.ts': testFile('alpha') });
    const first = await run(project);
    expect(first.outcome.exitCode).toBe(1);
    expect(first.report.run.errors.map((error) => error.code)).toEqual(['HOOK_FAILED']);
    expect(recordOf(project, first.report)).toEqual({ alpha: expect.any(String) });

    for (const again of [await run(project), await run(project)]) {
      expect(again.outcome.exitCode).toBe(1);
      expect(executed(again.report)).toEqual(['consumer']);
    }
    edit(project, 'tests/auth.setup.e2e.ts', setup(''));
    const clean = await run(project);
    expect(clean.outcome.exitCode).toBe(0);
    expect(Object.keys(recordOf(project, first.report))).toEqual(['alpha', 'consumer']);
    const control = await run(project);
    expect(executed(control.report)).toEqual([]);
    expect(control.outcome.exitCode).toBe(0);

    edit(project, 'tests/auth.setup.e2e.ts', setup(" throw new Error('teardown broke'); "));
    expect((await run(project, {}, { sinceLastRun: false })).outcome.exitCode).toBe(1);
    expect(recordOf(project, first.report)).toEqual({ alpha: expect.any(String) });
  });

  it.each([false, true])('settles a serial skip after a failed retry launch only without a prior member failure (failed: %s)', async (failed) => {
    const project = fixture({
      'tests/recovery.e2e.ts': `import { test } from 'e2e';
test.describe('flow', { serial: true, retries: 2 }, () => {
  test('optional', async ({ screen }) => {
    ${failed ? "await screen.navigate('/');" : ''}
    test.skip(true, 'not applicable');
  });
  test('checkout', async ({ screen }) => { await screen.navigate('/'); });
});`,
    });
    const { engine } = createFakeEngine({
      onOpen(_options, index) {
        if (index === 1) throw engineFailure('ENGINE_FAILURE', 'lost on retry');
      },
      onNavigate(_url, index) {
        if (index === 0) throw new Error('first navigation failed');
      },
    });
    const config = { targets: [{ name: 'fake', engine }], failOnSkippedFailure: true };
    const first = await run(project, config);
    expect(first.report.run.serialGroups[0]?.attempts.map((attempt) => attempt.status)).toEqual(['failed', 'failed', 'passed']);
    expect(first.report.run.serialGroups[0]?.attempts[1]).toMatchObject({ cutRetry: true, error: { phase: 'launch', message: 'lost on retry' } });
    expect(first.report.run.results.map((result) => result.status)).toEqual(['skipped', 'flaky']);
    expect(first.outcome.exitCode).toBe(failed ? 1 : 0);
    expect(executed((await run(project, config)).report)).toEqual(failed ? ['checkout', 'optional'] : []);
  });

  it('still fails once nothing changed, when the run failed for a retry that skipped after a failure', async () => {
    const skipping = (fails: boolean) =>
      `import { test, expect } from 'e2e';\nconst seen = globalThis as { gammaAttempts?: number };\ntest('gamma', { retries: 1 }, async () => {\n  seen.gammaAttempts = (seen.gammaAttempts ?? 0) + 1;\n  if (${fails} && seen.gammaAttempts % 2 === 1) expect.soft(1).toBe(2);\n  else test.skip(true, 'gave up');\n});\n`;
    delete (globalThis as { gammaAttempts?: number }).gammaAttempts;
    const project = fixture({ ...THREE_TESTS, 'tests/gamma.e2e.ts': skipping(true) });
    for (const again of [await run(project, { failOnSkippedFailure: true }), await run(project, { failOnSkippedFailure: true }), await run(project, { failOnSkippedFailure: true })]) {
      expect(again.outcome.exitCode).toBe(1);
      expect(again.report.run.results.find((result) => result.titlePath.at(-1) === 'gamma')).toMatchObject({ selected: true, status: 'skipped', skip: { cause: 'explicit' } });
    }
    const lenient = await run(project);
    expect(lenient.outcome.exitCode).toBe(0);
    expect(executed((await run(project)).report)).toEqual([]);

    edit(project, 'tests/gamma.e2e.ts', skipping(false));
    expect((await run(project, { failOnSkippedFailure: true })).outcome.exitCode).toBe(0);
    const control = await run(project, { failOnSkippedFailure: true });
    expect(executed(control.report)).toEqual([]);
    expect(control.outcome.exitCode).toBe(0);
  });

  it('still fails once nothing changed, when the run failed for a rejection no test carries', async () => {
    const leaking = "import { test } from 'e2e';\ntest('alpha', async () => {});\ntest.afterAll(() => { if (process.env['SINCE_LAST_RUN_LEAK'] === '1') void Promise.reject(new Error('late')); });\n";
    const project = fixture({ 'tests/a-leaks.e2e.ts': leaking, 'tests/b-next.e2e.ts': testFile('beta'), 'e2e.config.ts': CLI_CONFIG });
    const flagged = async (leak: boolean, sinceLastRun = true) => {
      const notices: string[] = [];
      const outcome = await runExistingWithConfigFile(project, {
        runOptions: {
          env: { ...LOCAL_ENV, SINCE_LAST_RUN_LEAK: leak ? '1' : '0' },
          sinceLastRun,
          onEvent: (event) => {
            if (event.type === 'notice' && event.target === 'filter') notices.push(event.message);
          },
        },
      });
      return { outcome, notices };
    };
    const first = cli(project, ['run', '--since-last-run', '--reporter', 'list'], { SINCE_LAST_RUN_LEAK: '1' });
    expect(first.output).toContain('UNHANDLED_REJECTION');
    expect(first.output).toContain('2 passed');
    expect(first.exitCode).toBe(1);
    for (const { outcome } of [await flagged(true), await flagged(true)]) {
      expect(outcome.report.run.errors.map((error) => error.code)).toContain('UNHANDLED_REJECTION');
      expect(outcome.exitCode).toBe(1);
      expect(outcome.report.run.summary.passed).toBe(2);
    }
    expect((await flagged(false)).outcome.exitCode).toBe(0);
    const control = await flagged(false);
    expect(control.notices).toEqual(['left out all 2 tests']);
    expect(control.outcome.exitCode).toBe(0);

    expect((await flagged(true, false)).outcome.exitCode).toBe(1);
    const next = await flagged(true);
    expect(next.outcome.report.run.summary.passed).toBe(2);
    expect(next.outcome.exitCode).toBe(1);
  });

  it('records the working tree on every run when git ignores the whole output directory', async () => {
    const project = fixture({ ...THREE_TESTS, '.gitignore': '.e2e/\n' });
    expect(executed((await run(project)).report)).toEqual(['alpha', 'beta', 'gamma']);
    const second = await run(project);
    expect(second.notices).toEqual(['left out all 3 tests']);
    expect(second.outcome.exitCode).toBe(0);
    edit(project, 'src/app.ts', 'export const version = 2;\n');
    const third = await run(project);
    expect(executed(third.report)).toEqual(['alpha', 'beta', 'gamma']);
    expect(third.outcome.exitCode).toBe(0);
  });

  it('records the working tree when the ignored output directory holds a tracked file', async () => {
    const project = fixture({ ...THREE_TESTS, '.gitignore': '.e2e/\n' });
    mkdirSync(path.join(project.dir, '.e2e'), { recursive: true });
    writeFileSync(path.join(project.dir, '.e2e', '.gitkeep'), '');
    runGit(project.dir, 'add', '--force', '.e2e/.gitkeep');
    runGit(project.dir, 'commit', '--quiet', '-m', 'keep the output directory');
    expect(executed((await run(project)).report)).toEqual(['alpha', 'beta', 'gamma']);
    const second = await run(project);
    expect(second.notices).toEqual(['left out all 3 tests']);
    expect(second.outcome.exitCode).toBe(0);
  });

  it('still fails once nothing changed, when the run failed for the cleanup of a setup that passed', async () => {
    const marks = globalThis as { failNextCleanup?: boolean };
    try {
      let fault = true;
      const { engine } = createFakeEngine({
        storage: true,
        onClose: () => {
          if (marks.failNextCleanup !== true) return;
          marks.failNextCleanup = false;
          if (fault) throw new Error('cleanup broke');
        },
      });
      const config = { targets: [{ name: 'fake', engine }] } satisfies E2EConfig;
      const setup = "import { test } from 'e2e';\ntest.setup('seed', { sessions: ['seeded'] }, async ({ session }) => {\n  await session.save('seeded');\n  (globalThis as { failNextCleanup?: boolean }).failNextCleanup = true;\n});\n";
      const consumer = "import { test } from 'e2e';\ntest('consumer', { session: 'seeded' }, async () => {});\n";
      const project = fixture({ 'tests/auth.setup.e2e.ts': setup, 'tests/consumer.e2e.ts': consumer, 'tests/alpha.e2e.ts': testFile('alpha') });
      const first = await run(project, config);
      expect(JSON.stringify(first.report)).toContain('cleanup broke');
      expect(first.outcome.exitCode).not.toBe(0);
      for (const again of [await run(project, config), await run(project, config)]) {
        expect(again.outcome.exitCode).not.toBe(0);
        expect(executed(again.report)).toEqual(['consumer']);
        expect(again.notices).toEqual(['kept 1 of 2 tests, left out 1']);
      }
      fault = false;
      expect((await run(project, config)).outcome.exitCode).toBe(0);
      expect((await run(project, config)).notices).toEqual(['left out all 2 tests']);
      fault = true;
      expect((await run(project, config, { sinceLastRun: false })).outcome.exitCode).not.toBe(0);
      const next = await run(project, config);
      expect(next.outcome.exitCode).not.toBe(0);
      expect(next.notices).toEqual(['kept 1 of 2 tests, left out 1']);
    } finally {
      delete marks.failNextCleanup;
    }
  });

  it('owes a run to the tests a run without the flag selected and never started, since its engine failed to prepare', async () => {
    const fake = createFakeEngine({ storage: true }).engine;
    let broken = false;
    const engine = {
      ...fake,
      async provision() {
        if (broken) throw new Error('prepare broke');
        return {};
      },
    };
    const config = { targets: [{ name: 'fake', engine }] } satisfies E2EConfig;
    const project = fixture();
    expect(executed((await run(project, config)).report)).toEqual(['alpha', 'beta', 'gamma']);
    const report = readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8');

    broken = true;
    const plain = await run(project, config, { sinceLastRun: false, grep: [/alpha/] });
    expect(JSON.stringify(plain.report.run.errors)).toContain('prepare broke');
    expect(plain.outcome.exitCode).not.toBe(0);
    expect(readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8')).toBe(report);
    expect(Object.values(readRecord(project).settled).map((entry) => entry.testId.split('::').at(-1)).toSorted((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual(['beta', 'gamma']);

    const next = await run(project, config);
    expect(JSON.stringify(next.report.run.errors)).toContain('prepare broke');
    expect(next.outcome.exitCode).not.toBe(0);
    broken = false;
    const healed = await run(project, config);
    expect(healed.notices).toEqual(['kept 1 of 3 tests, left out 2']);
    expect(healed.outcome.exitCode).toBe(0);
  });

  it('settles no test of a run whose report could not be written, with the flag or without', async () => {
    const project = fixture({ ...THREE_TESTS, 'e2e.config.ts': CLI_CONFIG });
    const reportPath = path.join(project.dir, '.e2e', 'report.json');
    const errorCodes = (outcome: { report: Report1Document }) => outcome.report.run.errors.map((error) => error.code);
    const block = () => {
      rmSync(reportPath, { recursive: true, force: true });
      mkdirSync(path.join(reportPath, 'in-the-way'), { recursive: true });
    };
    mkdirSync(path.dirname(reportPath), { recursive: true });
    block();
    const first = cli(project, ['run', '--since-last-run', '--reporter', 'list']);
    expect(first.output).toContain('REPORT_WRITE_FAILED');
    expect(first.exitCode).not.toBe(0);
    expect(readRecord(project).settled).toEqual({});
    rmSync(reportPath, { recursive: true });
    const repaired = await run(project);
    expect(executed(repaired.report)).toEqual(['alpha', 'beta', 'gamma']);
    expect(repaired.outcome.exitCode).toBe(0);
    expect((await run(project)).notices).toEqual(['left out all 3 tests']);

    block();
    expect(errorCodes(await run(project, {}, { sinceLastRun: false }))).toContain('REPORT_WRITE_FAILED');
    rmSync(reportPath, { recursive: true });
    expect(executed((await run(project)).report)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('runs a test again that a run without the flag saw fail, though no file changed', async () => {
    const project = fixture({ ...THREE_TESTS, 'tests/gamma.e2e.ts': testFile('gamma', " if (process.env['GAMMA_FAILS'] === '1') throw new Error('gamma broke'); ") });
    const first = await run(project);
    expect(Object.keys(recordOf(project, first.report))).toEqual(['alpha', 'beta', 'gamma']);

    process.env['GAMMA_FAILS'] = '1';
    try {
      const plain = await run(project, {}, { sinceLastRun: false });
      expect(plain.outcome.exitCode).toBe(1);
      expect(Object.keys(recordOf(project, first.report))).toEqual(['alpha', 'beta']);
      const next = await run(project);
      expect(executed(next.report)).toEqual(['gamma']);
      expect(next.outcome.exitCode).toBe(1);
    } finally {
      delete process.env['GAMMA_FAILS'];
    }
    await run(project, {}, { sinceLastRun: false });
    expect(executed((await run(project)).report)).toEqual(['gamma']);
    expect(executed((await run(project)).report)).toEqual([]);
  });

  it('leaves out a test that skipped itself, so a run with nothing changed starts nothing', async () => {
    const project = fixture({ ...THREE_TESTS, 'tests/gamma.e2e.ts': testFile('gamma', " test.skip(true, 'not here'); ") });
    const first = await run(project);
    expect(Object.keys(recordOf(project, first.report))).toEqual(['alpha', 'beta', 'gamma']);
    const second = await run(project);
    expect(executed(second.report)).toEqual([]);
    expect(second.notices).toEqual(['left out all 3 tests']);
  });

  it('runs every test under another config that shares the output, and starts a record of its own', async () => {
    const project = fixture();
    await run(project);
    expect(executed((await run(project)).report)).toEqual([]);

    const other = await run(project, { retries: 1 });
    expect(executed(other.report)).toEqual(['alpha', 'beta', 'gamma']);
    expect(other.notices).toEqual(["--since-last-run: the last run's record is of another config, so every test runs"]);
    expect(executed((await run(project, { retries: 1 })).report)).toEqual([]);
  });

  it('lists what a run would leave out without moving the record, through the public list() and run()', async () => {
    const project = fixture();
    const config = { targets: [{ name: 'fake', engine: createFakeEngine({ storage: true }).engine }] } satisfies E2EConfig;
    const ran = await publicRunner.run({ cwd: project.dir, config, sinceLastRun: true });
    expect(ran.exitCode).toBe(0);
    const file = path.join(project.dir, '.e2e', 'since-last-run.json');
    const record = readFileSync(file, 'utf8');

    const unchanged = await listExisting(project, { config, sinceLastRun: true });
    expect(unchanged.pairs.map((pair) => [pair.title, pair.disposition, pair.filter])).toEqual(['alpha', 'beta', 'gamma'].map((title) => [title, 'filtered', 'since-last-run']));

    edit(project, 'src/app.ts', 'export const version = 2;\n');
    const changed = await publicRunner.list({ cwd: project.dir, config, sinceLastRun: true });
    expect(changed.pairs.map((pair) => pair.disposition)).toEqual(['run', 'run', 'run']);
    expect(readFileSync(file, 'utf8')).toBe(record);
  });

  it('refuses both ways of naming the change at once, before anything runs', async () => {
    const project = fixture();
    const { outcome } = await run(project, {}, { changedSince: 'main' });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.report.run.errors.map((error) => error.code)).toEqual(['INVALID_CONFIG']);
    expect(existsSync(path.join(project.dir, '.e2e', 'since-last-run.json'))).toBe(false);
  });

  it('takes a config with a filter named since-last-run, which it does not call', async () => {
    const project = fixture();
    const { filter, calls } = leaveOutAll('since-last-run');
    await run(project, { filters: [filter] });
    const second = await run(project, { filters: [filter] });
    expect(second.report.run.errors).toEqual([]);
    expect(second.report.run.filters).toEqual([{ name: 'since-last-run', candidates: 3, excluded: 3 }]);
    expect(calls).toEqual([]);
  });

  it('runs through the CLI: e2e run --since-last-run twice, then e2e list', () => {
    const project = fixture({ ...THREE_TESTS, 'e2e.config.ts': CLI_CONFIG });
    const first = cli(project, ['run', '--since-last-run', '--reporter', 'list']);
    expect(first.exitCode).toBe(0);
    expect(first.output).toContain('--since-last-run: no run has recorded the working tree yet, so every test runs');
    expect(first.output).toContain('3 passed');

    const second = cli(project, ['run', '--since-last-run', '--reporter', 'list']);
    expect(second.exitCode).toBe(0);
    expect(second.output).toContain(' filter  since-last-run  left out all 3 tests');

    edit(project, 'src/app.ts', 'export const version = 2;\n');
    const listed = cli(project, ['list', '--since-last-run']);
    expect(listed.exitCode).toBe(0);
    expect(listed.output).toContain('--since-last-run: no selected test has passed against the working tree as it is, so they all run');

    const both = cli(project, ['run', '--since-last-run', '--changed-since', 'main']);
    expect(both.exitCode).toBe(2);
    expect(both.output).toContain('--since-last-run and --changed-since each name what the change is measured from; pass one');
  });
});
