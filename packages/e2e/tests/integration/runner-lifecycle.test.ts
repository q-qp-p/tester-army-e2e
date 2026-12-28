import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import {
  createProject,
  listExisting,
  listProject,
  resultByTitle,
  runExisting,
  runProject,
  runExistingWithConfigFile,
  runProjectWithConfigFile,
  workerFakeConfigSource,
  type RunOutcome,
} from '../helpers/run-project.ts';
import type { FinishedRun } from '../../src/index.ts';

function byFileAndIndex(a: RunOutcome['results'][number], b: RunOutcome['results'][number]): number {
  if (a.test.file === b.test.file) return a.test.declarationIndex - b.test.declarationIndex;
  return a.test.file < b.test.file ? -1 : 1;
}

describe('runner lifecycle', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it(
    'runs hooks in specification order',
    async () => {
      const hooksFile = `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.HOOK_LOG!, entry + '\\n');

test.beforeAll(() => log('beforeAll:file'));
test.afterAll(() => log('afterAll:file'));
test.beforeEach(() => log('beforeEach:file'));
test.afterEach(() => log('afterEach:file'));

test.describe('group', () => {
  test.beforeAll(() => log('beforeAll:group'));
  test.afterAll(() => log('afterAll:group'));
  test.beforeEach(() => log('beforeEach:group'));
  test.afterEach(() => log('afterEach:group'));

  test('inside group', async ({ platform }) => {
    log('body:' + platform);
  });

  // Declared after the test: still applies, after this scope's earlier hooks.
  test.beforeEach(() => log('beforeEach:group-late'));
  test.afterEach(() => log('afterEach:group-late'));
});

// File-scope hooks declared below the group still wrap the group's own hooks.
test.beforeEach(() => log('beforeEach:file-late'));
test.afterEach(() => log('afterEach:file-late'));
`;
      const logPath = path.join('/tmp', `e2e-hooks-${Date.now()}.log`);
      process.env['HOOK_LOG'] = logPath;
      const { outcome, project } = await runProject({ 'tests/hooks.e2e.ts': hooksFile }, {});
      expect(resultByTitle(outcome, 'inside group').status).toBe('passed');
      const entries = readFileSync(logPath, 'utf8').trim().split('\n');
      expect(entries).toEqual([
        'beforeAll:file',
        'beforeAll:group',
        'beforeEach:file',
        'beforeEach:file-late',
        'beforeEach:group',
        'beforeEach:group-late',
        'body:fake',
        'afterEach:group-late',
        'afterEach:group',
        'afterEach:file-late',
        'afterEach:file',
        'afterAll:group',
        'afterAll:file',
      ]);
      expect(existsSync(path.join(project.dir, '.e2e', 'junit.xml'))).toBe(false);
      project.cleanup();
    },
    120_000,
  );

  it(
    'skips the running test from its body with test.skip(condition, reason), keeping the steps that ran',
    async () => {
      const file = `import { test } from 'e2e';

test('single organization', async ({ app }) => {
  await app.open();
  const organizations = 1;
  test.skip(organizations < 2, 'the demo tenant has a single organization');
  throw new Error('unreachable after a skip');
});

test('condition false runs on', async () => {
  test.skip(false, 'never');
});

test('unset condition runs on', async () => {
  test.skip(undefined as unknown as boolean, 'only on CI');
});

test('string condition skips with the second argument as the reason', async () => {
  test.skip('1' as unknown as boolean, 'the real reason');
});

test('promise condition', async () => {
  test.skip(Promise.resolve(false) as unknown as boolean, 'async check');
});

test('function condition', async () => {
  test.skip((() => false) as unknown as boolean, 'not called');
});

test('bare skip', async () => {
  test.skip();
});

test.setup('sign in', { sessions: ['admin'] }, async ({ session }) => {
  test.skip(true, 'a setup may not skip');
  await session.save('admin');
});

test.setup('sign in on CI only', { sessions: ['viewer'] }, async ({ session }) => {
  test.skip(undefined as unknown as boolean, 'only on CI');
  await session.save('viewer');
});

test('viewer consumer', { session: 'viewer' }, async () => {});

test('consumer', { session: 'admin' }, async () => {});
`;
      const { outcome, project } = await runProject({ 'tests/runtime-skip.e2e.ts': file }, {});
      const conditional = resultByTitle(outcome, 'single organization');
      expect(conditional.status).toBe('skipped');
      expect(conditional.skip).toEqual({ cause: 'explicit', reason: 'the demo tenant has a single organization' });
      expect(conditional.attempts).toHaveLength(1);
      expect(conditional.attempts[0]?.status).toBe('skipped');
      expect(conditional.attempts[0]?.steps.map((step) => step.api)).toEqual(['app.open']);
      expect(resultByTitle(outcome, 'condition false runs on').status).toBe('passed');
      expect(resultByTitle(outcome, 'unset condition runs on').status).toBe('passed');
      expect(resultByTitle(outcome, 'sign in on CI only').status).toBe('passed');
      expect(resultByTitle(outcome, 'viewer consumer').status).toBe('passed');
      const stringCondition = resultByTitle(outcome, 'string condition skips with the second argument as the reason');
      expect(stringCondition.skip).toEqual({ cause: 'explicit', reason: 'the real reason' });
      const promise = resultByTitle(outcome, 'promise condition');
      expect(promise.status).toBe('failed');
      expect(promise.attempts[0]?.error).toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining('test.skip() got a Promise'),
      });
      const fn = resultByTitle(outcome, 'function condition');
      expect(fn.status).toBe('failed');
      expect(fn.attempts[0]?.error).toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining('test.skip() got a function'),
      });
      expect(resultByTitle(outcome, 'bare skip').skip).toEqual({ cause: 'explicit', reason: 'skipped' });
      const setup = resultByTitle(outcome, 'sign in');
      expect(setup.status).toBe('failed');
      expect(setup.attempts[0]?.error?.code).toBe('INVALID_ARGUMENT');
      expect(setup.attempts[0]?.error?.message).toContain('test.skip() cannot skip a setup test');
      expect(resultByTitle(outcome, 'consumer').skip?.cause).toBe('setup-failed');
      expect(outcome.exitCode).toBe(1);
      project.cleanup();
    },
    120_000,
  );

  it(
    'keeps the suite realm across a runtime skip and keeps a skipped serial member skipped',
    async () => {
      const file = `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.HOOK_LOG!, entry + '\\n');

test.beforeAll(() => log('beforeAll:file'));
test.afterAll(() => log('afterAll:file'));

test('skips first', async () => {
  test.skip(true, 'not applicable here');
});

test('runs second', async () => {
  log('body:second');
});

test.describe('wizard', { serial: true }, () => {
  test('step 1 skips', async () => {
    test.skip('nothing to set up');
  });
  test('step 2 runs', async () => {
    log('body:step2');
  });
});
`;
      const logPath = path.join('/tmp', `e2e-skiprealm-${Date.now()}.log`);
      process.env['HOOK_LOG'] = logPath;
      const { outcome, project } = await runProject({ 'tests/skip-realm.e2e.ts': file }, {});
      expect(resultByTitle(outcome, 'skips first').status).toBe('skipped');
      expect(resultByTitle(outcome, 'runs second').status).toBe('passed');
      const step1 = resultByTitle(outcome, 'step 1 skips');
      expect(step1.status).toBe('skipped');
      expect(step1.skip).toEqual({ cause: 'explicit', reason: 'nothing to set up' });
      expect(resultByTitle(outcome, 'step 2 runs').status).toBe('passed');
      expect(outcome.report.run.summary).toMatchObject({ selected: 4, executed: 4, passed: 2, skipped: 2 });
      expect(outcome.exitCode).toBe(0);
      expect(readFileSync(logPath, 'utf8').trim().split('\n')).toEqual([
        'beforeAll:file',
        'body:second',
        'afterAll:file',
        'beforeAll:file',
        'body:step2',
        'afterAll:file',
      ]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'skips test.skipIf(true) and test.runIf(false) tests at collection and runs test.runIf(true), each located at its own line',
    async () => {
      const file = `import { test } from 'e2e';

test.skipIf(true)('skipIf true', async () => {
  throw new Error('a skipIf(true) body must never run');
});
test.runIf(false)('runIf false', async () => {
  throw new Error('a runIf(false) body must never run');
});
test.skipIf(true)('with reason', { skip: 'not on this platform' }, async () => {});
test.runIf(true)('runIf true', async ({ platform }) => {
  if (platform !== 'fake') throw new Error('unexpected platform ' + platform);
});
test('plain', async () => {});
`;
      const { outcome, project } = await runProject({ 'tests/conditional.e2e.ts': file }, {});
      for (const title of ['skipIf true', 'runIf false']) {
        const skipped = resultByTitle(outcome, title);
        expect(skipped.skip).toEqual({ cause: 'explicit', reason: 'skipped' });
        expect(skipped.attempts).toEqual([]);
      }
      expect(resultByTitle(outcome, 'with reason').skip).toEqual({ cause: 'explicit', reason: 'not on this platform' });
      const plain = resultByTitle(outcome, 'plain').test.source!;
      expect(plain.file).toMatch(/tests\/conditional\.e2e\.ts$/);
      const lines = file.split('\n');
      const lineOf = (title: string): number => lines.findIndex((line) => line.includes(`'${title}'`));
      const located = outcome.results.map((result) => [
        result.test.title,
        result.status,
        result.test.source?.file,
        result.test.source?.line,
      ]);
      expect(located).toEqual(
        [
          ['skipIf true', 'skipped'],
          ['runIf false', 'skipped'],
          ['with reason', 'skipped'],
          ['runIf true', 'passed'],
          ['plain', 'passed'],
        ].map(([title, status]) => [title, status, plain.file, plain.line - lineOf('plain') + lineOf(title!)]),
      );
      expect(outcome.exitCode).toBe(0);
      project.cleanup();
    },
    120_000,
  );

  it(
    'reports test.fixme tests skipped with the reason fixme, registered or from a body or hook',
    async () => {
      const file = `import { test } from 'e2e';

test.fixme('registered', async () => {
  throw new Error('a test.fixme(title, fn) body must never run');
});

test('conditional', async ({ app }) => {
  await app.open();
  test.fixme(true, 'flaky on webkit');
  throw new Error('unreachable after a fixme');
});

test('condition false runs on', async () => {
  test.fixme(false);
});

test('unset condition runs on', async () => {
  test.fixme(undefined, 'only on CI');
});

test('promise condition', async () => {
  test.fixme(Promise.resolve(false), 'async check');
});

test('bare', async () => {
  test.fixme();
});

test('blank reason', async () => {
  test.fixme('   ');
});

test.describe('hooked', () => {
  test.beforeEach(() => {
    test.fixme('hook says not yet');
  });
  test('member', async () => {
    throw new Error('unreachable after a fixme in beforeEach');
  });
});

test.setup('sign in', { sessions: ['admin'] }, async ({ session }) => {
  test.fixme(true, 'a setup may not skip');
  await session.save('admin');
});

test('consumer', { session: 'admin' }, async () => {});
`;
      const { outcome, project } = await runProject({ 'tests/fixme.e2e.ts': file }, {});
      const registered = resultByTitle(outcome, 'registered');
      expect(registered.status).toBe('skipped');
      expect(registered.skip).toEqual({ cause: 'fixme', reason: 'fixme' });
      expect(registered.attempts).toEqual([]);
      const conditional = resultByTitle(outcome, 'conditional');
      expect(conditional.status).toBe('skipped');
      expect(conditional.skip).toEqual({ cause: 'fixme', reason: 'fixme: flaky on webkit' });
      expect(conditional.attempts[0]?.steps.map((step) => step.api)).toEqual(['app.open']);
      expect(resultByTitle(outcome, 'condition false runs on').status).toBe('passed');
      expect(resultByTitle(outcome, 'unset condition runs on').status).toBe('passed');
      const promise = resultByTitle(outcome, 'promise condition');
      expect(promise.status).toBe('failed');
      expect(promise.attempts[0]?.error).toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining('test.fixme() got a Promise'),
      });
      expect(resultByTitle(outcome, 'bare').skip).toEqual({ cause: 'fixme', reason: 'fixme' });
      expect(resultByTitle(outcome, 'blank reason').skip).toEqual({ cause: 'fixme', reason: 'fixme' });
      expect(resultByTitle(outcome, 'member').skip).toEqual({ cause: 'fixme', reason: 'fixme: hook says not yet' });
      const setup = resultByTitle(outcome, 'sign in');
      expect(setup.status).toBe('failed');
      expect(setup.attempts[0]?.error).toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining('test.fixme() cannot skip a setup test'),
      });
      expect(resultByTitle(outcome, 'consumer').skip?.cause).toBe('setup-failed');
      assertValidReport(outcome.report);
      expect(outcome.exitCode).toBe(1);
      project.cleanup();
    },
    120_000,
  );

  it(
    'runs one test per test.each and test.for row with the row and the fixtures, each located at its call',
    async () => {
      const file = `import { test } from 'e2e';

test.each([{ user: 'Ada' }, { user: 'Grace' }])('signs in as $user', async ({ user }, { platform }) => {
  if (platform !== 'fake') throw new Error('unexpected platform ' + platform);
  if (user !== 'Ada' && user !== 'Grace') throw new Error('unexpected row ' + user);
});
test.each([[1, 2, 3]])('%i + %i = %i', async (a, b, sum, { platform }) => {
  if (a + b !== sum || platform !== 'fake') throw new Error('bad arguments');
});
test.for([[2, 2]])('pair %i and %i', async ([a, b], { platform }) => {
  if (a !== b || platform !== 'fake') throw new Error('bad arguments');
});
test.each(['left', 'right'])('fails on %s', { skip: 'not this one' }, async () => {
  throw new Error('a skipped row must never run');
});
test.each([{ ok: false }])('row $ok fails', async ({ ok }) => {
  if (!ok) throw new Error('row says fail');
});
test('plain', async () => {});
`;
      const { outcome, project } = await runProject({ 'tests/each.e2e.ts': file }, {});
      const plain = resultByTitle(outcome, 'plain').test.source!;
      expect(plain.file).toMatch(/tests\/each\.e2e\.ts$/);
      const rows: Array<[string, string]> = [
        ['signs in as Ada', 'passed'],
        ['signs in as Grace', 'passed'],
        ['1 + 2 = 3', 'passed'],
        ['pair 2 and 2', 'passed'],
        ['fails on left', 'skipped'],
        ['fails on right', 'skipped'],
        ['row false fails', 'failed'],
        ['plain', 'passed'],
      ];
      expect(outcome.results.map((result) => result.test.title).toSorted()).toEqual(rows.map(([title]) => title).toSorted());
      const line = (title: string): number => {
        const result = resultByTitle(outcome, title);
        expect([title, result.status, result.test.source?.file]).toEqual([title, rows.find(([row]) => row === title)![1], plain.file]);
        return result.test.source!.line;
      };
      expect(line('signs in as Grace')).toBe(line('signs in as Ada'));
      expect(line('fails on right')).toBe(line('fails on left'));
      const calls = ['signs in as Ada', '1 + 2 = 3', 'pair 2 and 2', 'fails on left', 'row false fails', 'plain'].map(line);
      expect(calls).toEqual([...new Set(calls)].toSorted((a, b) => a - b));
      expect(resultByTitle(outcome, 'fails on left').skip).toEqual({ cause: 'explicit', reason: 'not this one' });
      expect(outcome.exitCode).toBe(1);
      project.cleanup();
    },
    120_000,
  );

  it(
    'keeps the fixme cause beside a failure that outranks the skip',
    async () => {
      const file = `import { test } from 'e2e';

test.afterEach(() => {
  throw new Error('teardown broke');
});
test('member', async () => {
  test.fixme('not ready');
});
`;
      const { outcome, project } = await runProject({ 'tests/fixme-failed.e2e.ts': file }, {});
      const member = resultByTitle(outcome, 'member');
      expect(member.status).toBe('failed');
      expect(member.attempts[0]).toMatchObject({ status: 'failed', skip: { cause: 'fixme', reason: 'fixme: not ready' } });
      assertValidReport(outcome.report);
      project.cleanup();
    },
    120_000,
  );

  it(
    'counts a serial member that marks itself fixme as executed, with the cause fixme',
    async () => {
      const file = `import { test } from 'e2e';

test.describe('wizard', { serial: true }, () => {
  test('step 1 is not ready', async () => {
    test.fixme('crashes on step 1');
  });
  test('step 2 runs', async () => {});
});
`;
      const { outcome, project } = await runProject({ 'tests/fixme-serial.e2e.ts': file }, {});
      const step1 = resultByTitle(outcome, 'step 1 is not ready');
      expect(step1.status).toBe('skipped');
      expect(step1.skip).toEqual({ cause: 'fixme', reason: 'fixme: crashes on step 1' });
      expect(resultByTitle(outcome, 'step 2 runs').status).toBe('passed');
      expect(outcome.report.run.summary).toMatchObject({ selected: 2, executed: 2, passed: 1, skipped: 1 });
      assertValidReport(outcome.report);
      expect(outcome.exitCode).toBe(0);
      project.cleanup();
    },
    120_000,
  );

  it(
    'rejects test.fixme(condition) outside a test body at collection, pointing at test.fixme(title, fn)',
    async () => {
      const file = `import { test } from 'e2e';

test.fixme(true, 'not here');
test('never registered', async () => {});
`;
      const { outcome, project } = await runProject({ 'tests/fixme-outside.e2e.ts': file }, {});
      expect(outcome.exitCode).toBe(2);
      expect(outcome.report.run.errors.map((error) => error.code)).toEqual(['COLLECTION_ERROR']);
      expect(outcome.report.run.errors[0]?.message).toContain(
        'test.fixme(condition, reason) skips the running test and must be called inside a test body; to mark a test fixme at collection, register it with test.fixme(title, fn)',
      );
      project.cleanup();
    },
    120_000,
  );

  it(
    'points a Promise condition in a beforeAll hook at the test body, as for any condition',
    async () => {
      const file = `import { test } from 'e2e';

test.describe('skips from beforeAll', () => {
  test.beforeAll(() => {
    test.skip(Promise.resolve(false), 'async check');
  });
  test('skip member', async () => {});
});

test.describe('fails from beforeAll', () => {
  test.beforeAll(() => {
    test.fail(Promise.resolve(false), 'async check');
  });
  test('fail member', async () => {});
});
`;
      const { outcome, project } = await runProject({ 'tests/before-all-promise.e2e.ts': file }, {});
      const hookErrors = outcome.report.run.errors.filter((error) => error.code === 'HOOK_FAILED');
      expect(hookErrors.map((error) => error.scopeId).toSorted((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual(['fails from beforeAll', 'skips from beforeAll']);
      for (const error of hookErrors) {
        expect(error.message).toContain('must be called inside a test body');
        expect(error.message).not.toContain('Promise');
      }
      assertValidReport(outcome.report);
      project.cleanup();
    },
    120_000,
  );

  it(
    'rejects test.skip(condition) outside a test body at collection',
    async () => {
      const file = `import { test } from 'e2e';

test.skip(true, 'not here');
test('never registered', async () => {});
`;
      const { outcome, project } = await runProject({ 'tests/skip-outside.e2e.ts': file }, {});
      expect(outcome.exitCode).toBe(2);
      expect(outcome.report.run.errors.map((error) => error.code)).toEqual(['COLLECTION_ERROR']);
      expect(outcome.report.run.errors[0]?.message).toContain(
        'test.skip(condition, reason) skips the running test and must be called inside a test body; to skip at collection, pass { skip: true } or a reason string as the test option',
      );
      project.cleanup();
    },
    120_000,
  );

  it('names test.fixme() when it refuses one from an afterEach hook', async () => {
    const file = `import { afterEach, test } from 'e2e';

afterEach(() => {
  test.fixme(true, 'too late');
});
test('passes before an afterEach fixme', async () => {});
`;
    const { outcome, project } = await runProject({ 'tests/late-fixme.e2e.ts': file }, {});
    try {
      const result = resultByTitle(outcome, 'passes before an afterEach fixme');
      expect(result.status).toBe('failed');
      expect(result.attempts[0]?.error).toMatchObject({
        code: 'INVALID_ARGUMENT',
        phase: 'afterEach',
        message: expect.stringMatching(/test\.fixme\(\) cannot skip a test from an afterEach hook or a fixture teardown/),
      });
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it(
    'refuses test.skip() from an afterEach hook or a fixture teardown with INVALID_ARGUMENT',
    async () => {
      const file = `import { afterEach, beforeEach, describe, expect, test as base } from 'e2e';

const test = base.extend<{ resource: number }>({
  resource: async ({}, use) => {
    await use(1);
    test.skip(true, 'too late');
  },
});

test('skips from a fixture teardown', async ({ resource }) => {
  expect(resource).toBe(1);
});

describe('late', () => {
  afterEach(() => {
    base.skip('too late');
  });
  base('passes before an afterEach skip', async () => {});
  base('fails before an afterEach skip', async () => {
    expect(1).toBe(2);
  });
});

describe('skipped first', () => {
  beforeEach(() => {
    base.skip(true, 'flag off');
  });
  afterEach(() => {
    base.skip(true, 'flag off');
  });
  base('skips in both hooks', async () => {});
});

describe('soft failure then skip', () => {
  afterEach(() => {
    base.skip(true, 'too late');
  });
  base('fails softly, then skips', async () => {
    expect.soft(1).toBe(2);
    base.skip(true, 'flag off');
  });
});
`;
      const { outcome, project } = await runProject({ 'tests/late-skip.e2e.ts': file }, {});
      const late = /test\.skip\(\) cannot skip a test from an afterEach hook or a fixture teardown/;
      for (const title of ['skips from a fixture teardown', 'passes before an afterEach skip']) {
        const result = resultByTitle(outcome, title);
        expect(result.status).toBe('failed');
        expect(result.skip).toBeUndefined();
        expect(result.attempts[0]?.error).toMatchObject({ code: 'INVALID_ARGUMENT', phase: 'afterEach', message: expect.stringMatching(late) });
      }
      const failed = resultByTitle(outcome, 'fails before an afterEach skip');
      expect(failed.attempts[0]?.error?.code).toBe('ASSERTION_FAILED');
      expect(failed.attempts[0]?.secondaryErrors).toEqual([expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(late) })]);
      const skippedTwice = resultByTitle(outcome, 'skips in both hooks');
      expect(skippedTwice.status).toBe('skipped');
      expect(skippedTwice.skip?.reason).toBe('flag off');
      expect(skippedTwice.attempts[0]?.error).toBeUndefined();
      expect(skippedTwice.attempts[0]?.secondaryErrors ?? []).toEqual([]);
      const softThenSkip = resultByTitle(outcome, 'fails softly, then skips');
      expect(softThenSkip.status).toBe('failed');
      expect(softThenSkip.attempts[0]?.error?.code).toBe('ASSERTION_FAILED');
      expect(softThenSkip.attempts[0]?.secondaryErrors).toEqual([expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(late) })]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'runs the named file past broken files it did not name, and fails a run that names one or names none',
    async () => {
      const files = {
        'tests/good.e2e.ts': `import { test } from 'e2e';\n\ntest('runs', async () => {});\n`,
        'tests/broken.e2e.ts': `import { missing } from './not-written-yet.ts';\nimport { test } from 'e2e';\n\ntest('never collected', async () => { missing(); });\n`,
        'tests/invalid.e2e.ts': `import { test } from 'e2e';\n\ntest('no body', 'not a function' as never);\n`,
        'tests/duplicate.e2e.ts': `import { test } from 'e2e';\n\ntest('twice', async () => {});\ntest('twice', async () => {});\n`,
        'tests/unknown-target.e2e.ts': `import { test } from 'e2e';\n\ntest('pays', { targets: ['ios'] }, async () => {});\n`,
      };
      const notices: string[] = [];
      const narrowed = await runProject(files, {
        runOptions: { files: ['tests/good.e2e.ts'], onEvent: (event) => { if (event.type === 'notice' && event.source.kind === 'collect') notices.push(`${event.level}: ${event.message}`); } },
      });
      expect(narrowed.outcome.exitCode).toBe(0);
      expect(narrowed.outcome.report.run.results.map((result) => result.titlePath.at(-1))).toEqual(['runs']);
      expect(notices).toEqual([
        expect.stringMatching(/^warning: skipped tests\/broken\.e2e\.ts, which no positional selected and which failed to collect: Cannot find module .*not-written-yet\.ts/),
        expect.stringMatching(/^warning: skipped tests\/duplicate\.e2e\.ts, which no positional selected and which failed to collect: duplicate title path twice/),
        expect.stringMatching(/^warning: skipped tests\/invalid\.e2e\.ts, which no positional selected and which failed to collect: test body function is required$/),
        expect.stringMatching(/^warning: skipped tests\/unknown-target\.e2e\.ts, which no positional selected and which failed to collect: test "pays" in tests\/unknown-target\.e2e\.ts names target "ios", which targets does not define/),
      ]);
      narrowed.project.cleanup();

      const named = await runProject(files, { runOptions: { files: ['tests/broken.e2e.ts'] } });
      expect(named.outcome.exitCode).toBe(2);
      expect(named.outcome.report.run.errors.map((error) => error.code)).toEqual(['COLLECTION_ERROR']);
      expect(named.outcome.report.run.errors[0]?.message).toMatch(/^failed to collect tests\/broken\.e2e\.ts: /);
      named.project.cleanup();

      const whole = await runProject(files, {});
      expect(whole.outcome.exitCode).toBe(2);
      expect(whole.outcome.report.run.errors.map((error) => error.code)).toEqual(['COLLECTION_ERROR']);
      expect(whole.outcome.report.run.errors[0]?.message).toMatch(/failed to collect tests\/broken\.e2e\.ts/);
      whole.project.cleanup();
    },
    120_000,
  );

  it(
    'skips scope tests when beforeAll fails and reports hook-failed',
    async () => {
      const file = `import { test } from 'e2e';

test.describe('broken scope', () => {
  test.beforeAll(() => {
    throw new Error('suite setup exploded');
  });
  test('unreachable', async () => {});
});

test('independent survives', async ({ app }) => {
  await app.open();
});
`;
      const { outcome, project } = await runProject({ 'tests/hookfail.e2e.ts': file }, {});
      const skipped = resultByTitle(outcome, 'unreachable');
      expect(skipped.status).toBe('skipped');
      expect(skipped.skip?.cause).toBe('hook-failed');
      expect(resultByTitle(outcome, 'independent survives').status).toBe('passed');
      expect(outcome.exitCode).not.toBe(0);
      project.cleanup();
    },
    120_000,
  );

  it(
    'runs afterAll for a realm a failing test discards',
    async () => {
      const file = `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.HOOK_LOG!, entry + '\\n');

test.beforeAll(() => log('beforeAll'));
test.afterAll(() => log('afterAll'));

test('first fails', async () => {
  log('body:first');
  throw new Error('boom');
});

test('second passes', async ({ app }) => {
  log('body:second');
  await app.open();
});
`;
      const logPath = path.join('/tmp', `e2e-discard-${Date.now()}.log`);
      process.env['HOOK_LOG'] = logPath;
      const { outcome, project } = await runProject({ 'tests/discard.e2e.ts': file }, {});
      expect(resultByTitle(outcome, 'first fails').status).toBe('failed');
      expect(resultByTitle(outcome, 'second passes').status).toBe('passed');
      expect(readFileSync(logPath, 'utf8').trim().split('\n')).toEqual([
        'beforeAll',
        'body:first',
        'afterAll',
        'beforeAll',
        'body:second',
        'afterAll',
      ]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'runs suite hooks for serial groups and setup tests',
    async () => {
      const file = `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.HOOK_LOG!, entry + '\\n');

test.beforeAll(() => log('beforeAll:file'));
test.afterAll(() => log('afterAll:file'));

test.setup('seed', { sessions: ['seeded'] }, async ({ screen, session }) => {
  log('body:setup');
  await screen.navigate('/storage');
  await session.save('seeded');
});

test.describe('wizard', { serial: true }, () => {
  test.beforeAll(() => log('beforeAll:wizard'));
  test.afterAll(() => log('afterAll:wizard'));

  test('step 1', async ({ app }) => {
    log('body:step1');
    await app.open();
  });

  test('step 2', async () => {
    log('body:step2');
  });
});

test('consumer', { session: 'seeded' }, async ({ app }) => {
  log('body:consumer');
  await app.open();
});
`;
      const logPath = path.join('/tmp', `e2e-suitehooks-${Date.now()}.log`);
      process.env['HOOK_LOG'] = logPath;
      const { outcome, project } = await runProject({ 'tests/hooks.e2e.ts': file }, {});
      expect(resultByTitle(outcome, 'seed').status).toBe('passed');
      expect(resultByTitle(outcome, 'step 1').status).toBe('passed');
      expect(resultByTitle(outcome, 'step 2').status).toBe('passed');
      expect(resultByTitle(outcome, 'consumer').status).toBe('passed');
      expect(outcome.exitCode).toBe(0);
      expect(readFileSync(logPath, 'utf8').trim().split('\n')).toEqual([
        'beforeAll:file',
        'body:setup',
        'afterAll:file',
        'beforeAll:file',
        'beforeAll:wizard',
        'body:step1',
        'body:step2',
        'afterAll:wizard',
        'afterAll:file',
        'beforeAll:file',
        'body:consumer',
        'afterAll:file',
      ]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'skips every serial member behind a failing beforeAll and fails the group',
    async () => {
      const file = `import { test } from 'e2e';

test.describe('wizard', { serial: true }, () => {
  test.beforeAll(() => {
    throw new Error('wizard setup exploded');
  });
  test('step 1', async () => {});
  test('step 2', async () => {});
});
`;
      const { outcome, project } = await runProject({ 'tests/serialhook.e2e.ts': file }, {});
      for (const title of ['step 1', 'step 2']) {
        const result = resultByTitle(outcome, title);
        expect(result.status).toBe('skipped');
        expect(result.skip?.cause).toBe('hook-failed');
      }
      const group = outcome.report.run.serialGroups[0]!;
      expect(group.status).toBe('failed');
      expect(group.attempts).toHaveLength(1);
      expect(group.attempts[0]!.error?.code).toBe('HOOK_FAILED');
      expect(outcome.report.run.summary).toMatchObject({ selected: 2, executed: 0, skipped: 2 });
      expect(outcome.exitCode).not.toBe(0);
      project.cleanup();
    },
    120_000,
  );

  it(
    'keeps the failed attempts when a retry hits a beforeAll failure',
    async () => {
      const file = `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'e2e';

test.beforeAll(() => {
  if (existsSync(process.env.RETRY_MARKER!)) throw new Error('second realm cannot boot');
});

test('fails then cannot retry', { retries: 1 }, async ({ app }) => {
  await app.open();
  writeFileSync(process.env.RETRY_MARKER!, 'attempted');
  throw new Error('first attempt fails');
});
`;
      const serialFile = `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'e2e';

test.describe('checkout', { serial: true, retries: 1 }, () => {
  test.beforeAll(() => {
    if (existsSync(process.env.SERIAL_RETRY_MARKER!)) throw new Error('retry setup unavailable');
  });
  test('basket', async () => {});
  test('pay', async () => {
    writeFileSync(process.env.SERIAL_RETRY_MARKER!, 'attempted');
    throw new Error('payment declined');
  });
});
`;
      const marker = path.join('/tmp', `e2e-retryhook-${Date.now()}`);
      process.env['RETRY_MARKER'] = marker;
      process.env['SERIAL_RETRY_MARKER'] = `${marker}-serial`;
      const { outcome, project } = await runProject({ 'tests/retryhook.e2e.ts': file, 'tests/serialretryhook.e2e.ts': serialFile }, {});
      const result = resultByTitle(outcome, 'fails then cannot retry');
      expect(result.status).toBe('failed');
      expect(result.attempts).toHaveLength(1);
      expect(result.attempts[0]!.error?.message).toContain('first attempt fails');
      expect(resultByTitle(outcome, 'basket').status).toBe('passed');
      expect(resultByTitle(outcome, 'pay').status).toBe('failed');
      expect(outcome.report.run.serialGroups[0]!.attempts.map((attempt) => attempt.error?.code)).toEqual(['ERROR', 'HOOK_FAILED']);
      expect(outcome.report.run.summary).toMatchObject({ passed: 1, failed: 2 });
      expect(outcome.exitCode).toBe(1);
      project.cleanup();
    },
    120_000,
  );

  it(
    'retries failed attempts in fresh realms and reports flaky',
    async () => {
      const file = `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'e2e';

test('flaky test', { retries: 2 }, async ({ app }) => {
  await app.open();
  const marker = process.env.FLAKY_MARKER!;
  if (!existsSync(marker)) {
    writeFileSync(marker, 'attempted');
    throw new Error('first attempt fails');
  }
});
`;
      const marker = path.join('/tmp', `e2e-flaky-${Date.now()}`);
      process.env['FLAKY_MARKER'] = marker;
      const { outcome, project } = await runProject({ 'tests/flaky.e2e.ts': file }, {});
      const result = resultByTitle(outcome, 'flaky test');
      expect(result.status).toBe('flaky');
      expect(result.attempts).toHaveLength(2);
      expect(result.attempts[0]!.status).toBe('failed');
      expect(result.attempts[1]!.status).toBe('passed');
      expect(outcome.exitCode).toBe(0);
      project.cleanup();
    },
    120_000,
  );

  it(
    'times out slow tests and still reports afterward',
    async () => {
      const file = `import { test } from 'e2e';

test('sleeps forever', { timeout: 1500 }, async ({ app }) => {
  await app.open();
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});
`;
      const { outcome, project } = await runProject({ 'tests/slow.e2e.ts': file }, {});
      const result = resultByTitle(outcome, 'sleeps forever');
      expect(result.status).toBe('timed-out');
      expect(outcome.exitCode).toBe(1);
      project.cleanup();
    },
    120_000,
  );

  it(
    'counts a serial member executed when its body ran in an earlier group attempt',
    async () => {
      const file = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { test } from 'e2e';

const log = process.env.HOOK_LOG!;
const attempt = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\\n').length : 0);

test.describe('wizard', { serial: true, retries: 1 }, () => {
  test('step 1 breaks on the retry', async () => {
    appendFileSync(log, 'attempt\\n');
    if (attempt() === 2) throw new Error('step 1 broke');
  });
  test('step 2 breaks first', async () => {
    if (attempt() === 1) throw new Error('step 2 broke');
  });
});
`;
      process.env['HOOK_LOG'] = path.join('/tmp', `e2e-serialretry-${Date.now()}.log`);
      const { outcome, project } = await runProject({ 'tests/serialretry.e2e.ts': file }, {});
      const members = outcome.report.run.serialGroups[0]!.attempts.map((entry) => entry.members.map((member) => member.status));
      expect(members).toEqual([
        ['passed', 'failed'],
        ['failed', 'skipped'],
      ]);
      const step2 = resultByTitle(outcome, 'step 2 breaks first');
      expect(step2).toMatchObject({ status: 'skipped', skip: { cause: 'serial-predecessor-failed', reason: '"step 1 breaks on the retry" failed in this group attempt' } });
      expect(outcome.report.run.summary).toMatchObject({ selected: 2, executed: 2, failed: 1, skipped: 1 });
      project.cleanup();
    },
    120_000,
  );

  it(
    'runs serial groups as one unit with shared state and predecessor skips',
    async () => {
      const file = `import { test, expect } from 'e2e';

test.describe('wizard', { serial: true }, () => {
  let shared = 0;

  test('step 1 increments', async ({ app, screen }) => {
    await app.open();
    shared += 1;
    await screen.getByRole('button', { name: 'Increment' }).tap();
    await expect(screen.getByRole('status')).toHaveText('1');
  });

  test('step 2 sees shared module and app state', async ({ screen, app }) => {
    if (shared !== 1) throw new Error('module state was not preserved: ' + shared);
    await app.open();
    await screen.getByRole('button', { name: 'Increment' }).tap();
  });

  test('step 3 fails', async () => {
    throw new Error('wizard broke here');
  });

  test('step 4 never runs', async () => {});
});
`;
      const { outcome, project } = await runProject({ 'tests/serial.e2e.ts': file }, { appUrl: app.url });
      expect(resultByTitle(outcome, 'step 1 increments').status).toBe('passed');
      expect(resultByTitle(outcome, 'step 3 fails').status).toBe('failed');
      const step4 = resultByTitle(outcome, 'step 4 never runs');
      expect(step4.status).toBe('skipped');
      expect(step4.skip?.cause).toBe('serial-predecessor-failed');

      assertValidReport(outcome.report);
      const run = outcome.report['run'] as Record<string, unknown>;
      const groups = run['serialGroups'] as Record<string, unknown>[];
      expect(groups).toHaveLength(1);
      const group = groups[0]!;
      expect(group['status']).toBe('failed');
      const attempts = group['attempts'] as Record<string, unknown>[];
      expect(attempts).toHaveLength(1);
      const members = attempts[0]!['members'] as Record<string, unknown>[];
      expect(members.map((member) => member['status'])).toEqual([
        'passed',
        'passed',
        'failed',
        'skipped',
      ]);
      expect(outcome.report.run.summary).toMatchObject({ selected: 4, executed: 3, skipped: 1 });
      expect(outcome.exitCode).toBe(1);
      expect(outcome.report.run.status).toBe('failed');
      project.cleanup();
    },
    120_000,
  );

  it(
    'writes junit.xml beside the report from the same document when the junit reporter is selected',
    async () => {
      const file = `import { test } from 'e2e';
test('passes', { tags: ['smoke'] }, async () => {});
test('fails', async () => {
  throw new Error('junit reports this');
});
`;
      const { outcome, project } = await runProject(
        { 'tests/junit.e2e.ts': file },
        { config: { reporters: ['junit'] } },
      );
      expect(outcome.exitCode).toBe(1);
      expect(outcome.report.run.results.map((result) => result.tags)).toEqual([['smoke'], []]);
      expect(outcome.reportPath).toBe(path.join(project.dir, '.e2e', 'report.json'));
      const xml = readFileSync(path.join(project.dir, '.e2e', 'junit.xml'), 'utf8');
      expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<testsuites ')).toBe(true);
      expect(xml).toContain(
        '<testsuite name="tests/junit.e2e.ts" tests="2" failures="1" errors="0" skipped="0"',
      );
      expect(readdirSync(path.join(project.dir, '.e2e')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'lists the selected pairs in report order without running anything',
    async () => {
      const files = {
        'tests/list.e2e.ts': `import { test } from 'e2e';
test('plain', async () => {});
test.describe('group', () => {
  test('nested', { tags: ['smoke'] }, async () => {});
  test('left out', { skip: 'not today' }, async () => {});
});
`,
        'tests/other.e2e.ts': `import { test } from 'e2e';
test('other', { tags: ['smoke'] }, async () => {});
`,
      };
      const { pairs, unmatched, targets, project } = await listProject(files, {});
      expect(pairs.map((pair) => [pair.file, pair.titlePath.join(' > '), pair.target, pair.disposition])).toEqual([
        ['tests/list.e2e.ts', 'plain', 'fake', 'run'],
        ['tests/list.e2e.ts', 'group > nested', 'fake', 'run'],
        ['tests/list.e2e.ts', 'group > left out', 'fake', 'skip'],
        ['tests/other.e2e.ts', 'other', 'fake', 'run'],
      ]);
      expect(pairs.map((pair) => pair.tags)).toEqual([[], ['smoke'], [], ['smoke']]);
      expect(pairs[2]?.reason).toBe('not today');
      expect(pairs[0]).toMatchObject({ id: expect.any(String), agent: 'default', source: { file: 'tests/list.e2e.ts' } });
      expect(unmatched).toEqual([]);
      expect(targets).toEqual(['fake']);
      expect(existsSync(path.join(project.dir, '.e2e'))).toBe(false);
      project.cleanup();

      const grepped = await listProject(files, { listOptions: { grep: [/^plain$/] } });
      expect(grepped.pairs.map((pair) => [pair.title, pair.disposition, pair.reason])).toEqual([
        ['plain', 'run', undefined],
        ['nested', 'filtered', 'title does not match --grep'],
        ['left out', 'filtered', 'title does not match --grep'],
        ['other', 'filtered', 'title does not match --grep'],
      ]);
      grepped.project.cleanup();

      const dotted = await listProject(files, {
        config: { tests: './tests/**/*.e2e.ts' },
      });
      expect(dotted.pairs.map((pair) => pair.title)).toEqual(['plain', 'nested', 'left out', 'other']);
      dotted.project.cleanup();
    },
    120_000,
  );

  it(
    'lists through a config path, reports unmatched positionals, and sees an edited file on the next call',
    async () => {
      const project = createProject({
        'e2e.config.ts': workerFakeConfigSource(1),
        'tests/edit.e2e.ts': `import { test } from 'e2e';
test('first', async () => {});
`,
      });
      const first = await listExisting(project, { config: 'e2e.config.ts', files: ['tests/edit.e2e.ts', 'tests/missing.e2e.ts'] });
      expect(first.pairs.map((pair) => pair.title)).toEqual(['first']);
      expect(first.unmatched).toEqual(['tests/missing.e2e.ts']);
      expect(first.targets).toEqual(['fake']);

      writeFileSync(
        path.join(project.dir, 'tests/edit.e2e.ts'),
        `import { test } from 'e2e';
test('first', async () => {});
test('second', async () => {});
`,
      );
      const second = await listExisting(project, { config: 'e2e.config.ts' });
      expect(second.pairs.map((pair) => pair.title)).toEqual(['first', 'second']);
      project.cleanup();
    },
    120_000,
  );

  it(
    'runs every selected test n times under --repeat-each, each run its own result, and --last-failed names a test any repeat of which failed',
    async () => {
      const files = {
        'tests/repeat.e2e.ts': `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'e2e';
const marker = new URL('./ran-once', import.meta.url);
test('steady', async () => {});
test('breaks the second time', async ({ app }) => {
  await app.open();
  if (existsSync(marker)) throw new Error('second run breaks');
  writeFileSync(marker, '');
});
`,
      };
      const { outcome, project } = await runProject(files, { runOptions: { repeatEach: 3, retries: 0 } });
      expect(outcome.exitCode).toBe(1);
      const results = outcome.report.run.results.toSorted((a, b) => a.declarationIndex - b.declarationIndex || a.repeat - b.repeat);
      expect(results.map((result) => [result.titlePath[0], result.repeat, result.status])).toEqual([
        ['steady', 0, 'passed'],
        ['steady', 1, 'passed'],
        ['steady', 2, 'passed'],
        ['breaks the second time', 0, 'passed'],
        ['breaks the second time', 1, 'failed'],
        ['breaks the second time', 2, 'failed'],
      ]);
      expect(new Set(results.map((result) => result.id)).size).toBe(6);
      expect(results[0]!.id).toBe(resultId(results[0]!.testId, 'fake', 'default'));
      const paths = results[4]!.attempts[0]!.artifacts.flatMap((artifact) => (artifact.path === undefined ? [] : [artifact.path]));
      expect(paths.length).toBeGreaterThan(0);
      expect(paths.every((artifactPath) => artifactPath.split('/')[0]!.endsWith(results[4]!.id.slice(0, 16)))).toBe(true);
      expect(outcome.report.run.summary).toMatchObject({ selected: 6, executed: 6, passed: 4, failed: 2 });

      let handed: FinishedRun | undefined;
      const rerun = await runExisting(project, {
        runOptions: { lastFailed: true },
        config: {
          reporters: [
            {
              name: 'capture',
              onRunFinished: async (run) => {
                handed = run;
              },
            },
          ],
        },
      });
      expect(rerun.results.filter((result) => result.selected).map((result) => result.test.title)).toEqual(['breaks the second time']);
      expect(handed?.lastRun?.run.id).toBe(outcome.report.run.id);

      const invalid = await runExisting(project, { runOptions: { repeatEach: 0 } });
      expect(invalid.exitCode).toBe(2);
      expect(invalid.report.run.errors.map((error) => error.message)).toEqual(['repeatEach must be a positive safe integer, got 0']);
      project.cleanup();
    },
    120_000,
  );

  it(
    'stops at --max-failures: the rest is skipped with the reason and the exit code is the failures\' own',
    async () => {
      const files = {
        'tests/limit.e2e.ts': `import { test } from 'e2e';
test('first fails', async () => { throw new Error('one'); });
test('second fails', async () => { throw new Error('two'); });
test('never runs', async () => {});
test('never runs either', async () => { throw new Error('three'); });
`,
      };
      const events: string[] = [];
      const { outcome, project } = await runProject(files, {
        runOptions: { maxFailures: 2, onEvent: (event) => { if (event.type === 'run-stopped') events.push(`${event.failures}/${event.limit}`); } },
      });
      expect(outcome.exitCode).toBe(1);
      expect(outcome.report.run.status).toBe('failed');
      expect(events).toEqual(['2/2']);
      const byDeclaration = outcome.results.toSorted((a, b) => a.test.declarationIndex - b.test.declarationIndex);
      expect(byDeclaration.map((result) => [result.test.title, result.status, result.skip?.cause])).toEqual([
        ['first fails', 'failed', undefined],
        ['second fails', 'failed', undefined],
        ['never runs', 'skipped', 'failure-limit'],
        ['never runs either', 'skipped', 'failure-limit'],
      ]);
      expect(byDeclaration[2]!.skip?.reason).toBe('run stopped after 2 failures (--max-failures 2)');

      const invalid = await runExisting(project, { runOptions: { maxFailures: 0 } });
      expect(invalid.exitCode).toBe(2);
      expect(invalid.report.run.errors.map((error) => [error.code, error.message])).toEqual([
        ['INVALID_CONFIG', 'maxFailures must be a positive safe integer, got 0'],
      ]);
      for (const [shard, message] of [
        [{ index: 1.5, total: 2 }, 'shard.index must be an integer from 1 through 2'],
        [{ index: 3, total: 2 }, 'shard.index must be an integer from 1 through 2'],
        [{ index: 1, total: 0 }, 'shard.total must be a positive safe integer, got 0'],
      ] as const) {
        const badShard = await runExisting(project, { runOptions: { shard } });
        expect(badShard.exitCode).toBe(2);
        expect(badShard.report.run.errors.map((error) => [error.code, error.message])).toEqual([['INVALID_CONFIG', message]]);
      }
      project.cleanup();
    },
    120_000,
  );

  it('rejects incomplete SDK shards before startup and accepts boundary shards', async () => {
    const project = createProject({
      'e2e.config.ts': workerFakeConfigSource(1),
      'tests/shard.e2e.ts': `import { test } from 'e2e';
test('selected', async () => {});
`,
    });
    try {
      for (const [field, message] of [
        ['index', 'shard.index is required'],
        ['total', 'shard.total is required'],
      ] as const) {
        const shard = { index: 1, total: 1 };
        Reflect.deleteProperty(shard, field);
        const events: string[] = [];
        const outcome = await runExisting(project, { runOptions: { shard, passWithNoTests: true, onEvent: (event) => { events.push(event.type); } } });
        expect(outcome.exitCode).toBe(2);
        expect(outcome.report.run.errors.map((error) => [error.code, error.message])).toEqual([['INVALID_CONFIG', message]]);
        expect(events).not.toContain('collected');
        await expect(listExisting(project, { shard })).rejects.toMatchObject({ code: 'INVALID_CONFIG', message });
      }
      const zeroIndex = await runExisting(project, { runOptions: { shard: { index: 0, total: 1 } } });
      expect(zeroIndex.exitCode).toBe(2);
      expect(zeroIndex.report.run.errors.map((error) => error.code)).toEqual(['INVALID_CONFIG']);
      await expect(listExisting(project, { shard: { index: 0, total: 1 } })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      for (const shard of [{ index: 1, total: 1 }, { index: 1, total: 2 }, { index: 2, total: 2 }]) {
        const outcome = await runExisting(project, { runOptions: { shard, passWithNoTests: true } });
        expect(outcome.exitCode).toBe(0);
        await expect(listExisting(project, { shard, passWithNoTests: true })).resolves.toBeDefined();
      }
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it(
    'stops at --max-failures inside a serial group and reports each member once',
    async () => {
      const files = {
        'tests/serial-limit.e2e.ts': `import { test } from 'e2e';
test.describe('wizard', { serial: true }, () => {
  test('step 1 fails', async () => { throw new Error('one'); });
  test('step 2', async () => {});
  test('step 3', async () => {});
});
test('after the group', async () => {});
test('after the group too', async () => {});
`,
      };
      let planned = 0;
      const { outcome, project } = await runProject(files, {
        runOptions: { maxFailures: 1, onEvent: (event) => { if (event.type === 'collected') planned = event.total; } },
      });
      expect(outcome.exitCode).toBe(1);
      expect(planned).toBe(5);
      const byDeclaration = outcome.results.toSorted((a, b) => a.test.declarationIndex - b.test.declarationIndex);
      expect(byDeclaration.map((result) => [result.test.title, result.status, result.skip?.cause])).toEqual([
        ['step 1 fails', 'failed', undefined],
        ['step 2', 'skipped', 'serial-predecessor-failed'],
        ['step 3', 'skipped', 'serial-predecessor-failed'],
        ['after the group', 'skipped', 'failure-limit'],
        ['after the group too', 'skipped', 'failure-limit'],
      ]);
      expect(outcome.report.run.summary.discovered).toBe(planned);
      expect(new Set(outcome.report.run.results.map((result) => result.id)).size).toBe(planned);
      assertValidReport(outcome.report);
      project.cleanup();
    },
    120_000,
  );

  it(
    'stops at maxDuration: the running test is interrupted, the rest skipped, RUN_TIMEOUT recorded, exit 1, and --last-failed runs them next',
    async () => {
      const sleeping = `import { test } from 'e2e';
test('sleeps past the limit', async () => {
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});
`;
      const project = createProject({
        'tests/first.e2e.ts': sleeping,
        'tests/second.e2e.ts': `import { test } from 'e2e';
test('never started', async () => {});
test('never started either', async () => {});
`,
        'e2e.config.ts': workerFakeConfigSource(1, '\n  maxDuration: 600_000,'),
      });
      const startedAt = Date.now();
      const stopped = await runExistingWithConfigFile(project, { runOptions: { maxDuration: 2_000 } });
      expect(Date.now() - startedAt).toBeLessThan(60_000);
      expect(stopped.exitCode).toBe(1);
      expect(stopped.status).toBe('failed');
      expect(stopped.report.run.summary).toMatchObject({ selected: 3, passed: 0, failed: 0, interrupted: 1, skipped: 2 });
      expect(resultByTitle(stopped, 'sleeps past the limit').status).toBe('interrupted');
      expect(resultByTitle(stopped, 'sleeps past the limit').attempts.at(-1)?.error?.message).toBe(
        'run interrupted in phase body: run stopped at its time limit of 2000 ms (--max-duration)',
      );
      for (const title of ['never started', 'never started either']) {
        expect(resultByTitle(stopped, title).skip).toEqual({ cause: 'time-limit', reason: 'run stopped at its time limit of 2000 ms (--max-duration)' });
      }
      expect(stopped.report.run.errors.map((error) => [error.code, error.category])).toEqual([['RUN_TIMEOUT', 'test']]);
      assertValidReport(stopped.report);

      writeFileSync(path.join(project.dir, 'e2e.config.ts'), workerFakeConfigSource(1, '\n  maxDuration: 2_000,'));
      const configStopped = await runExistingWithConfigFile(project, {});
      expect(configStopped.exitCode).toBe(1);
      expect(configStopped.report.run.errors.map((error) => [error.code, error.message])).toEqual([
        ['RUN_TIMEOUT', 'run stopped at its time limit of 2000 ms (maxDuration): the running tests end as interrupted, the rest are skipped'],
      ]);
      expect(resultByTitle(configStopped, 'sleeps past the limit').status).toBe('interrupted');
      expect(resultByTitle(configStopped, 'sleeps past the limit').attempts.at(-1)?.error?.message).toBe(
        'run interrupted in phase body: run stopped at its time limit of 2000 ms (maxDuration)',
      );
      for (const title of ['never started', 'never started either']) {
        expect(resultByTitle(configStopped, title).skip?.cause).toBe('time-limit');
      }

      writeFileSync(path.join(project.dir, 'tests', 'first.e2e.ts'), sleeping.replace('setTimeout(resolve, 60_000)', 'setTimeout(resolve, 0)'));
      const rerun = await runExistingWithConfigFile(project, { runOptions: { lastFailed: true } });
      expect(rerun.exitCode).toBe(0);
      const rerunRows = rerun.results.map((result) => [result.test.title, result.selected, result.status] as const);
      expect(rerunRows.toSorted(([a], [b]) => a.localeCompare(b))).toEqual([
        ['never started', true, 'passed'],
        ['never started either', true, 'passed'],
        ['sleeps past the limit', true, 'passed'],
      ]);

      const invalid = await runExistingWithConfigFile(project, { runOptions: { maxDuration: 0 } });
      expect(invalid.exitCode).toBe(2);
      expect(invalid.report.run.errors.map((error) => [error.code, error.message])).toEqual([
        ['INVALID_CONFIG', 'maxDuration must be a positive safe integer of milliseconds, got 0'],
      ]);
      const tooLong = await runExistingWithConfigFile(project, { runOptions: { maxDuration: 2 ** 31 } });
      expect(tooLong.exitCode).toBe(2);
      expect(tooLong.report.run.errors.map((error) => [error.code, error.message])).toEqual([
        ['INVALID_CONFIG', 'maxDuration must be at most 2147483647 milliseconds, got 2147483648'],
      ]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'an interrupt reports every test it never started, and --last-failed runs them next',
    async () => {
      const sleeping = `import { test } from 'e2e';
test('sleeps until interrupted', async () => {
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});
`;
      const project = createProject({
        'tests/first.e2e.ts': sleeping,
        'tests/second.e2e.ts': `import { test } from 'e2e';
test('never started', async () => {});
test('never started either', async () => {});
`,
        'e2e.config.ts': workerFakeConfigSource(1),
      });
      const controller = new AbortController();
      let planned = 0;
      const interrupted = await runExistingWithConfigFile(project, {
        runOptions: {
          interruptSignal: controller.signal,
          onEvent: (event) => {
            if (event.type === 'collected') planned = event.total;
            if (event.type === 'test-started') controller.abort();
          },
        },
      });
      expect(interrupted.exitCode).toBe(130);
      expect(interrupted.status).toBe('interrupted');
      expect(planned).toBe(3);
      expect(interrupted.report.run.summary.discovered).toBe(planned);
      expect(interrupted.report.run.summary).toMatchObject({ selected: 3, passed: 0, failed: 0, interrupted: 1, skipped: 2 });
      for (const title of ['never started', 'never started either']) {
        const result = resultByTitle(interrupted, title);
        expect(result.status).toBe('skipped');
        expect(result.skip).toEqual({ cause: 'infrastructure-unavailable', reason: 'run interrupted before execution' });
      }
      assertValidReport(interrupted.report);

      writeFileSync(path.join(project.dir, 'tests', 'first.e2e.ts'), sleeping.replace('setTimeout(resolve, 60_000)', 'setTimeout(resolve, 0)'));
      const rerun = await runExistingWithConfigFile(project, { runOptions: { lastFailed: true } });
      expect(rerun.exitCode).toBe(0);
      const byFile = rerun.results.toSorted(byFileAndIndex);
      expect(byFile.map((result) => [result.test.title, result.selected, result.status])).toEqual([
        ['sleeps until interrupted', true, 'passed'],
        ['never started', true, 'passed'],
        ['never started either', true, 'passed'],
      ]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'an interrupt during a serial group retry keeps each member\'s verdict from the attempt before it',
    async () => {
      const controller = new AbortController();
      let starts = 0;
      const startedAt = Date.now();
      const { outcome, project } = await runProjectWithConfigFile(
        {
          'tests/flow.e2e.ts': `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'e2e';
const marker = new URL('./failed-once', import.meta.url);
test.describe('flow', { serial: true }, () => {
  test('first step', async () => {
    if (!existsSync(marker)) {
      writeFileSync(marker, '');
      throw new Error('first attempt fails');
    }
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  });
  test('second step', async () => {});
});
`,
        },
        {
          configSource: workerFakeConfigSource(1, `\n  tests: 'tests/**/*.e2e.ts',\n  retries: 1,`),
          runOptions: {
            interruptSignal: controller.signal,
            onEvent: (event) => {
              if (event.type === 'test-started' && event.title === 'flow > first step' && (starts += 1) === 2) controller.abort();
            },
          },
        },
      );
      expect(outcome.exitCode).toBe(130);
      expect(Date.now() - startedAt).toBeLessThan(30_000);
      expect(outcome.report.run.serialGroups[0]?.attempts.map((attempt) => attempt.status)).toEqual(['failed', 'interrupted']);
      expect(resultByTitle(outcome, 'first step').status).toBe('failed');
      expect(outcome.report.run.summary).toMatchObject({ failed: 1, interrupted: 0 });
      assertValidReport(outcome.report);
      project.cleanup();
    },
    120_000,
  );
  it(
    'a forced interrupt still writes the junit and markdown files, so none of the previous run is left beside the report',
    async () => {
      const project = createProject({
        'tests/sleeps.e2e.ts': `import { test } from 'e2e';
test('sleeps until interrupted', async () => {
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});
`,
      });
      const output = path.join(project.dir, '.e2e');
      mkdirSync(output, { recursive: true });
      writeFileSync(path.join(output, 'summary.md'), '### 🟢 e2e: 3 passed\n');
      writeFileSync(path.join(output, 'junit.xml'), '<testsuites tests="3"/>\n');
      const force = new AbortController();
      const outcome = await runExisting(project, {
        appUrl: app.url,
        config: { tests: 'tests/**/*.e2e.ts', reporters: ['junit', 'markdown'] },
        runOptions: {
          forceSignal: force.signal,
          onEvent: (event) => {
            if (event.type === 'test-started') force.abort();
          },
        },
      });
      expect(outcome.exitCode).toBe(130);
      expect(outcome.report.run.summary).toMatchObject({ failed: 0, interrupted: 1 });
      expect(readFileSync(path.join(output, 'summary.md'), 'utf8')).toMatch(/^### ⏹️ e2e: 1 interrupted\n/u);
      expect(readFileSync(path.join(output, 'junit.xml'), 'utf8')).toContain('<skipped message="interrupted: ');
      const results = path.join(output, 'results');
      const pages = existsSync(results) ? readdirSync(results, { recursive: true }).map(String).filter((entry) => entry.endsWith('trace.md')) : [];
      expect(pages).toEqual([expect.stringMatching(/^sleeps-until-interrupted-[0-9a-f]{16}\/trace\.md$/)]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'a run-level model failure reports every queued test it never started, and --last-failed runs them next',
    async () => {
      const needsModel = `import { test } from 'e2e';
test('needs the model', async ({ app, agent }) => {
  await app.open();
  await agent.assert('anything');
});
`;
      const project = createProject({
        'tests/first.e2e.ts': needsModel,
        'tests/second.e2e.ts': `import { test } from 'e2e';
test('queued behind it', async () => {});
test('queued behind it too', async () => {});
`,
      });
      const aborted = await runExisting(project, {
        config: { tests: 'tests/**/*.e2e.ts', workers: 1 },
      });
      expect(aborted.exitCode).toBe(2);
      expect(aborted.report.run.errors.map((error) => error.code)).toEqual(['MODEL_UNAVAILABLE']);
      expect(aborted.report.run.errors[0]?.message).toContain('agent.assert');
      expect(aborted.report.run.summary.discovered).toBe(3);
      expect(['MODEL_UNAVAILABLE', 'INTERRUPTED']).toContain(resultByTitle(aborted, 'needs the model').attempts.at(-1)!.error!.code);
      for (const title of ['queued behind it', 'queued behind it too']) {
        const result = resultByTitle(aborted, title);
        expect(result.status).toBe('skipped');
        expect(result.attempts).toHaveLength(0);
        expect(result.skip).toEqual({ cause: 'infrastructure-unavailable', reason: 'run interrupted before execution' });
      }
      assertValidReport(aborted.report);

      writeFileSync(
        path.join(project.dir, 'tests', 'first.e2e.ts'),
        `import { test } from 'e2e';
test('needs the model', async ({ app }) => {
  await app.open();
});
`,
      );
      const rerun = await runExisting(project, {
        config: { tests: 'tests/**/*.e2e.ts', workers: 1 },
        runOptions: { lastFailed: true },
      });
      expect(rerun.exitCode).toBe(0);
      const byFile = rerun.results.toSorted(byFileAndIndex);
      expect(byFile.map((result) => [result.test.title, result.selected, result.status])).toEqual([
        ['needs the model', true, 'passed'],
        ['queued behind it', true, 'passed'],
        ['queued behind it too', true, 'passed'],
      ]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'runs only what the previous run did not pass under --last-failed, and needs a report to read',
    async () => {
      const files = {
        'tests/rerun.e2e.ts': `import { test } from 'e2e';
test('passes', async () => {});
test('fails', async () => {
  throw new Error('still broken');
});
test('also passes', async () => {});
`,
      };
      const fresh = await runProject(files, { runOptions: { lastFailed: true } });
      expect(fresh.outcome.exitCode).toBe(2);
      expect(fresh.outcome.report.run.errors.map((error) => [error.code, error.phase])).toEqual([['NO_LAST_RUN', 'collection']]);
      expect(fresh.outcome.report.run.errors[0]!.message).toContain(path.join(fresh.project.dir, '.e2e', 'report.json'));

      const first = await runExisting(fresh.project, {});
      expect(first.exitCode).toBe(1);
      const second = await runExisting(fresh.project, { runOptions: { lastFailed: true } });
      expect(second.exitCode).toBe(1);
      const byTitle = second.results.toSorted((a, b) => a.test.declarationIndex - b.test.declarationIndex);
      expect(byTitle.map((result) => [result.test.title, result.selected, result.status])).toEqual([
        ['passes', false, 'skipped'],
        ['fails', true, 'failed'],
        ['also passes', false, 'skipped'],
      ]);
      expect(byTitle[0]!.skip?.reason).toBe('did not fail in the last run');
      fresh.project.cleanup();
    },
    120_000,
  );

  it(
    '--last-failed runs a failed hook\'s scope again until the hook passes',
    async () => {
      const hooks = (teardown: string) => `import { test } from 'e2e';
test.describe('teardown', () => {
  test.afterAll(() => {
    ${teardown}
  });
  test('passes in the scope', async () => {});
});
test('passes outside it', async () => {});
`;
      const brokenBody = `import { test } from 'e2e';
test('fails', async () => {
  throw new Error('still broken');
});
`;
      const project = createProject({
        'tests/hooks.e2e.ts': hooks(`throw new Error('teardown broke');`),
        'tests/body.e2e.ts': brokenBody,
      });
      const selection = (outcome: RunOutcome) =>
        outcome.results
          .toSorted(byFileAndIndex)
          .map((result) => [result.test.title, result.selected, result.status]);
      const hookErrors = (outcome: RunOutcome) =>
        outcome.report.run.errors.map((error) => [error.code, error.phase, error.scopeId, error.scope]);

      const first = await runExisting(project, {});
      expect(first.exitCode).toBe(1);
      expect(hookErrors(first)).toEqual([['HOOK_FAILED', 'afterAll', 'teardown', { file: 'tests/hooks.e2e.ts', targetId: 'fake', titlePath: ['teardown'] }]]);
      assertValidReport(first.report);

      writeFileSync(path.join(project.dir, 'tests', 'body.e2e.ts'), brokenBody.replace(`throw new Error('still broken');`, ''));
      const second = await runExisting(project, { runOptions: { lastFailed: true } });
      expect(second.exitCode).toBe(1);
      expect(selection(second)).toEqual([
        ['fails', true, 'passed'],
        ['passes in the scope', true, 'passed'],
        ['passes outside it', false, 'skipped'],
      ]);
      expect(hookErrors(second)).toEqual([['HOOK_FAILED', 'afterAll', 'teardown', { file: 'tests/hooks.e2e.ts', targetId: 'fake', titlePath: ['teardown'] }]]);

      writeFileSync(path.join(project.dir, 'tests', 'hooks.e2e.ts'), hooks(''));
      const third = await runExisting(project, { runOptions: { lastFailed: true } });
      expect(third.exitCode).toBe(0);
      expect(selection(third)).toEqual([
        ['fails', false, 'skipped'],
        ['passes in the scope', true, 'passed'],
        ['passes outside it', false, 'skipped'],
      ]);
      expect(third.report.run.errors).toEqual([]);
      const fourth = await runExisting(project, { runOptions: { lastFailed: true } });
      expect(fourth.exitCode).toBe(2);
      expect(fourth.report.run.errors.map((error) => error.code)).toEqual(['NO_TESTS']);
      project.cleanup();
    },
    120_000,
  );

  it(
    '--last-failed runs every test again after a rejection no test carries, and stays red while it comes back',
    async () => {
      const leaking = `import { test } from 'e2e';
test('leaves a promise behind', async () => {});
test.afterAll(() => { void Promise.reject(new Error('order was not saved')); });
`;
      const failing = `import { test } from 'e2e';\ntest('fails', async () => { throw new Error('broken'); });\n`;
      const project = createProject({
        'tests/a.e2e.ts': leaking,
        'tests/b.e2e.ts': failing,
        'e2e.config.ts': workerFakeConfigSource(1),
      });
      const ran = (outcome: RunOutcome) => outcome.results.filter((result) => result.selected).map((result) => result.test.title).toSorted();
      const codes = (outcome: RunOutcome) => outcome.report.run.errors.map((error) => error.code);

      expect(codes(await runExistingWithConfigFile(project, {}))).toEqual(['UNHANDLED_REJECTION']);
      writeFileSync(path.join(project.dir, 'tests', 'b.e2e.ts'), failing.replace(`throw new Error('broken');`, ''));

      const again = await runExistingWithConfigFile(project, { runOptions: { lastFailed: true } });
      expect(ran(again)).toEqual(['fails', 'leaves a promise behind']);
      expect(codes(again)).toEqual(['UNHANDLED_REJECTION']);
      expect(again.exitCode).toBe(1);

      writeFileSync(path.join(project.dir, 'tests', 'a.e2e.ts'), leaking.replace(`void Promise.reject(new Error('order was not saved'));`, ''));
      const gone = await runExistingWithConfigFile(project, { runOptions: { lastFailed: true } });
      expect(ran(gone)).toEqual(['fails', 'leaves a promise behind']);
      expect(gone.exitCode).toBe(0);
      project.cleanup();
    },
    120_000,
  );

  it(
    '--last-failed keeps owing what the failure limit or another filter left out until a run carries it out',
    async () => {
      const failing = (title: string) => `import { test } from 'e2e';
test('${title}', async () => {
  throw new Error('${title} is broken');
});
`;
      const project = createProject({ 'tests/first.e2e.ts': failing('first'), 'tests/second.e2e.ts': failing('second') });
      const config = { tests: 'tests/**/*.e2e.ts', workers: 1 };
      const selection = (outcome: RunOutcome) =>
        outcome.results.toSorted((a, b) => (a.test.file < b.test.file ? -1 : 1)).map((result) => [result.test.title, result.selected, result.status, result.skip?.cause]);

      const limited = await runExisting(project, { config, runOptions: { maxFailures: 1 } });
      expect(limited.exitCode).toBe(1);
      expect(selection(limited)).toEqual([
        ['first', true, 'failed', undefined],
        ['second', true, 'skipped', 'failure-limit'],
      ]);

      writeFileSync(path.join(project.dir, 'tests', 'first.e2e.ts'), `import { test } from 'e2e';\ntest('first', async () => {});\n`);
      const rerun = await runExisting(project, { config, runOptions: { lastFailed: true, grep: [/first/] } });
      expect(rerun.exitCode).toBe(0);
      expect(selection(rerun)).toEqual([
        ['first', true, 'passed', undefined],
        ['second', false, 'skipped', 'filtered'],
      ]);
      expect(rerun.report.run.carried?.results.map((result) => [result.titlePath.at(-1), result.status, result.skip?.cause])).toEqual([['second', 'skipped', 'failure-limit']]);
      assertValidReport(rerun.report);

      const owed = await runExisting(project, { config, runOptions: { lastFailed: true } });
      expect(owed.exitCode).toBe(1);
      expect(selection(owed)).toEqual([
        ['first', false, 'skipped', 'filtered'],
        ['second', true, 'failed', undefined],
      ]);
      expect(owed.report.run.carried).toBeUndefined();
      project.cleanup();
    },
    120_000,
  );

  it(
    'selects positional directories and globs, and names the ones that matched nothing',
    async () => {
      const file = (title: string) => `import { test } from 'e2e';\ntest('${title}', async () => {});\n`;
      const files = {
        'tests/top.e2e.ts': file('top'),
        'tests/agent/one.e2e.ts': file('agent one'),
        'tests/agent/nested/two.e2e.ts': file('agent two'),
        'tests/other/three.e2e.ts': file('other three'),
      };
      const titles = (outcome: RunOutcome) =>
        outcome.results.filter((result) => result.selected).map((result) => result.test.title).toSorted();
      const unselected = (outcome: RunOutcome) =>
        outcome.results.filter((result) => !result.selected).map((result) => result.test.title).toSorted();

      const directory = await runProject(files, { runOptions: { files: ['tests/agent'] } });
      expect(directory.outcome.exitCode).toBe(0);
      expect(titles(directory.outcome)).toEqual(['agent one', 'agent two']);
      expect(unselected(directory.outcome)).toEqual(['other three', 'top']);
      directory.project.cleanup();

      const glob = await runProject(files, {
        runOptions: { files: ['tests/*/*.e2e.ts', 'tests/top.e2e.ts'] },
      });
      expect(glob.outcome.exitCode).toBe(0);
      expect(titles(glob.outcome)).toEqual(['agent one', 'other three', 'top']);
      glob.project.cleanup();

      const missing = await runProject(files, {
        runOptions: { files: ['tests/agnet', 'tests/*.spec.ts'] },
      });
      expect(missing.outcome.exitCode).toBe(2);
      expect(missing.outcome.report.run.errors.map((error) => [error.code, error.message])).toEqual([
        [
          'NO_TESTS',
          expect.stringMatching(
            /^no test file matched tests\/agnet, tests\/\*\.spec\.ts; the config globs discovered tests\/.* and \d+ more; pass --pass-with-no-tests to allow this$/,
          ),
        ],
      ]);
      missing.project.cleanup();
    },
    120_000,
  );
  it(
    'discards the realm after an afterAll failure so later tests start fresh',
    async () => {
      const file = `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.HOOK_LOG!, entry + '\\n');

test.beforeAll(() => log('beforeAll:file'));
test.afterAll(() => log('afterAll:file'));

test.describe('leaky', () => {
  test.afterAll(() => {
    log('afterAll:leaky');
    throw new Error('teardown exploded');
  });
  test('first', async () => { log('body:first'); });
});

test('later', async () => { log('body:later'); });
`;
      const logPath = path.join('/tmp', `e2e-afterall-fail-${Date.now()}.log`);
      process.env['HOOK_LOG'] = logPath;
      const { outcome, project } = await runProject({ 'tests/afterallfail.e2e.ts': file }, {});
      expect(resultByTitle(outcome, 'first').status).toBe('passed');
      expect(resultByTitle(outcome, 'later').status).toBe('passed');
      expect(readFileSync(logPath, 'utf8').trim().split('\n')).toEqual([
        'beforeAll:file',
        'body:first',
        'afterAll:leaky',
        'afterAll:file',
        'beforeAll:file',
        'body:later',
        'afterAll:file',
      ]);
      expect(outcome.report.run.errors.map((error) => [error.code, error.phase, error.scopeId])).toEqual([
        ['HOOK_FAILED', 'afterAll', 'leaky'],
      ]);
      expect(outcome.exitCode).toBe(1);
      project.cleanup();
    },
    120_000,
  );

  it(
    'ends a serial group attempt when a nested afterAll fails, skipping the rest without a retry',
    async () => {
      const file = `import { test } from 'e2e';

test.describe('wizard', { serial: true, retries: 1 }, () => {
  test.describe('inner', () => {
    test.afterAll(() => {
      throw new Error('inner teardown exploded');
    });
    test('step 1', async () => {});
  });
  test('step 2', async () => {});
});
`;
      const { outcome, project } = await runProject({ 'tests/serialafterall.e2e.ts': file }, {});
      const skipped = resultByTitle(outcome, 'step 2');
      expect(skipped.status).toBe('skipped');
      expect(skipped.skip?.cause).toBe('hook-failed');
      const group = outcome.report.run.serialGroups[0]!;
      expect(group.status).toBe('failed');
      expect(group.attempts).toHaveLength(1);
      expect(group.attempts[0]!.error?.code).toBe('HOOK_FAILED');
      expect(group.attempts[0]!.error?.phase).toBe('afterAll');
      expect(outcome.exitCode).not.toBe(0);
      project.cleanup();
    },
    120_000,
  );

  it.each(['nested', 'group'])('stops serial retries when the member and its %s afterAll fail together', async (scope) => {
    const file = `import { test } from 'e2e';
const reset = () => { throw new Error('reset failed'); };
test.describe('checkout', { serial: true, retries: 1 }, () => {
  ${scope === 'group' ? 'test.afterAll(reset);' : ''}
  test.describe('cart', () => {
    ${scope === 'nested' ? 'test.afterAll(reset);' : ''}
    test('add item', () => { throw new Error('cart failed'); });
  });
  test('confirm', () => {});
});`;
    const { outcome, project } = await runProject({ 'tests/checkout.e2e.ts': file }, {});
    try {
      expect(outcome.report.run.serialGroups[0]?.attempts.map((attempt) => attempt.error?.message)).toEqual(['cart failed']);
      expect(outcome.report.run.serialGroups[0]?.attempts[0]?.secondaryErrors).toMatchObject([{ code: 'HOOK_FAILED', phase: 'afterAll' }]);
      expect(resultByTitle(outcome, 'confirm').skip?.cause).toBe('serial-predecessor-failed');
      expect(outcome.report.run.errors).toMatchObject([{ code: 'HOOK_FAILED', phase: 'afterAll', message: 'afterAll failed: reset failed' }]);
      expect(outcome.exitCode).toBe(1);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it(
    'runs member hooks for every serial member and closes nested scopes as members finish',
    async () => {
      const file = `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.HOOK_LOG!, entry + '\\n');

test.beforeEach(() => log('beforeEach:file'));
test.afterEach(() => log('afterEach:file'));

test.describe('wizard', { serial: true }, () => {
  test.beforeEach(() => log('beforeEach:wizard'));
  test.afterEach(() => log('afterEach:wizard'));

  test.describe('inner', () => {
    test.beforeAll(() => log('beforeAll:inner'));
    test.afterAll(() => log('afterAll:inner'));
    test('step 1', async () => { log('body:step1'); });
  });

  test('step 2', async () => { log('body:step2'); });
});
`;
      const logPath = path.join('/tmp', `e2e-serialhooks-${Date.now()}.log`);
      process.env['HOOK_LOG'] = logPath;
      const { outcome, project } = await runProject({ 'tests/serialhooks.e2e.ts': file }, {});
      expect(outcome.exitCode).toBe(0);
      expect(readFileSync(logPath, 'utf8').trim().split('\n')).toEqual([
        'beforeAll:inner',
        'beforeEach:file',
        'beforeEach:wizard',
        'body:step1',
        'afterEach:wizard',
        'afterEach:file',
        'afterAll:inner',
        'beforeEach:file',
        'beforeEach:wizard',
        'body:step2',
        'afterEach:wizard',
        'afterEach:file',
      ]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'fails in phase beforeEach without running the body, and still runs afterEach',
    async () => {
      const file = `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.HOOK_LOG!, entry + '\\n');

test.beforeEach(() => {
  log('beforeEach');
  throw new Error('setup boom');
});
test.afterEach(() => log('afterEach'));

test('never runs', async () => { log('body'); });
`;
      const logPath = path.join('/tmp', `e2e-beforeeach-${Date.now()}.log`);
      process.env['HOOK_LOG'] = logPath;
      const { outcome, project } = await runProject({ 'tests/beforeeach.e2e.ts': file }, {});
      const result = resultByTitle(outcome, 'never runs');
      expect(result.status).toBe('failed');
      expect(result.attempts[0]!.error?.phase).toBe('beforeEach');
      expect(result.attempts[0]!.error?.message).toContain('setup boom');
      expect(readFileSync(logPath, 'utf8').trim().split('\n')).toEqual(['beforeEach', 'afterEach']);
      project.cleanup();
    },
    120_000,
  );

  it(
    'makes an afterEach failure primary after a pass and secondary after a body failure',
    async () => {
      const file = `import { test, expect } from 'e2e';

test.afterEach(async ({ screen }) => {
  // Fixtures keep working in teardown after the body failed.
  await expect(screen.getByRole('heading', { name: 'Home' })).toBeVisible();
  throw new Error('teardown boom');
});

test('passes', async ({ app }) => { await app.open(); });
test('fails', async ({ app }) => { await app.open(); throw new Error('body boom'); });
`;
      const { outcome, project } = await runProject({ 'tests/aftereach.e2e.ts': file }, { appUrl: app.url });
      const passes = resultByTitle(outcome, 'passes');
      expect(passes.status).toBe('failed');
      expect(passes.attempts[0]!.error?.phase).toBe('afterEach');
      expect(passes.attempts[0]!.error?.message).toContain('teardown boom');
      const fails = resultByTitle(outcome, 'fails');
      expect(fails.attempts[0]!.error?.phase).toBe('body');
      expect(fails.attempts[0]!.error?.message).toContain('body boom');
      expect(fails.attempts[0]!.secondaryErrors.map((error) => [error.phase, error.message])).toEqual([
        ['afterEach', 'teardown boom'],
      ]);
      project.cleanup();
    },
    120_000,
  );

  it(
    'gives afterEach a working fixture budget after the body timed out',
    async () => {
      const file = `import { appendFileSync } from 'node:fs';
import { test, expect } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.HOOK_LOG!, entry + '\\n');

test.afterEach(async ({ screen }) => {
  log('afterEach:start');
  await expect(screen.getByRole('heading', { name: 'Home' })).toBeVisible();
  log('afterEach:done');
});

test('sleeps forever', { timeout: 1500 }, async ({ app }) => {
  await app.open();
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});
`;
      const logPath = path.join('/tmp', `e2e-timeout-cleanup-${Date.now()}.log`);
      process.env['HOOK_LOG'] = logPath;
      const { outcome, project } = await runProject({ 'tests/timeoutcleanup.e2e.ts': file }, { appUrl: app.url });
      const result = resultByTitle(outcome, 'sleeps forever');
      expect(result.status).toBe('timed-out');
      expect(result.attempts[0]!.error?.phase).toBe('body');
      expect(result.attempts[0]!.secondaryErrors).toEqual([]);
      expect(readFileSync(logPath, 'utf8').trim().split('\n')).toEqual(['afterEach:start', 'afterEach:done']);
      project.cleanup();
    },
    120_000,
  );

  it(
    'cancels an afterEach hook that overruns cleanupTimeout and still runs the next one',
    async () => {
      const file = `import { appendFileSync } from 'node:fs';
import { test } from 'e2e';

const log = (entry: string) => appendFileSync(process.env.HOOK_LOG!, entry + '\\n');

// Declared first, so it runs last: teardown is reverse declaration order.
test.afterEach(() => log('afterEach:next'));

test.afterEach(async () => {
  log('afterEach:start');
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  log('afterEach:done');
});

test('passes', async ({ app }) => { await app.open(); });
`;
      const logPath = path.join('/tmp', `e2e-cleanup-overrun-${Date.now()}.log`);
      process.env['HOOK_LOG'] = logPath;
      const { outcome, project } = await runProject(
        { 'tests/overrun.e2e.ts': file },
        { config: { cleanupTimeout: 1000 } },
      );
      const result = resultByTitle(outcome, 'passes');
      expect(result.status).toBe('timed-out');
      expect(result.attempts[0]!.error?.phase).toBe('afterEach');
      expect(result.attempts[0]!.error?.message).toContain('afterEach hook timed out');
      expect(readFileSync(logPath, 'utf8').trim().split('\n')).toEqual(['afterEach:start', 'afterEach:next']);
      project.cleanup();
    },
    120_000,
  );

});
