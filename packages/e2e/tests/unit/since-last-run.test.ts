/**
 * What `--since-last-run` records and measures, in real throwaway git
 * repositories: the working tree as a tree object that leaves the checkout's
 * index alone, every way there is no record to measure from, which tests
 * have passed against the working tree as it is, and what a run's report
 * settles for the next.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it } from 'vitest';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import type { TestTargetPair } from '../../src/collect/select.ts';
import type { Report1Document } from '../../src/report/build.ts';
import type { TestFilterCandidate } from '../../src/run-types.ts';
import { measureSinceLastRun, recordSinceLastRun, unchangedSinceLastRun, type SettledTests, type SinceLastRun } from '../../src/run/since-last-run.ts';
import { commitFiles, initRepo, runGit, useTempDirs } from '../helpers/git-repo.ts';

const tempDir = useTempDirs();
const live = () => new AbortController().signal;
/** The digest of the config every project here runs under. */
const DIGEST = 'd'.repeat(64);

/** Measures the project at `cwd`, its output at `.e2e` and its cache at `.e2e/cache` there. */
function measure(cwd: string, interrupt = live(), budgetMs?: number): Promise<SinceLastRun> {
  const output = path.join(cwd, '.e2e');
  return measureSinceLastRun({ projectRoot: cwd, output, cache: { mode: 'off', store: undefined, dir: path.join(output, 'cache'), strict: false }, configDigest: DIGEST, configPath: path.join(cwd, 'e2e.config.ts'), ignoreSnapshots: false }, interrupt, budgetMs);
}

/** Writes `content` as the record of the project at `cwd`. */
function writeRecord(cwd: string, content: string): void {
  mkdirSync(path.join(cwd, '.e2e'), { recursive: true });
  writeFileSync(path.join(cwd, '.e2e', 'since-last-run.json'), content);
}

function filesIn(dir: string, tree: string): string[] {
  return runGit(dir, 'ls-tree', '-r', '--name-only', tree).split('\n');
}

describe('measureSinceLastRun', () => {
  it('records tracked, staged, and untracked files, never an ignored one or the output, and leaves the index as it was', async () => {
    const dir = tempDir();
    initRepo(dir);
    commitFiles(dir, { 'src/app.ts': 'one\n', '.gitignore': 'build/\n', '.e2e/cache/committed.json': '{}\n' });
    writeFileSync(path.join(dir, 'staged.ts'), 'new\n');
    runGit(dir, 'add', 'staged.ts');
    writeFileSync(path.join(dir, 'src', 'app.ts'), 'two\n');
    writeFileSync(path.join(dir, 'untracked.ts'), 'new\n');
    rmSync(path.join(dir, 'file.txt'));
    mkdirSync(path.join(dir, 'build'));
    writeFileSync(path.join(dir, 'build', 'out.js'), 'ignored\n');
    writeFileSync(path.join(dir, '.e2e', 'report.json'), '{}\n');
    // Staged content that is neither HEAD's nor the file's, which a plain `git rm --cached` refuses.
    writeFileSync(path.join(dir, '.e2e', 'cache', 'committed.json'), '{"staged":true}\n');
    runGit(dir, 'add', '.e2e/cache/committed.json');
    writeFileSync(path.join(dir, '.e2e', 'cache', 'committed.json'), '{"edited":true}\n');
    const status = runGit(dir, 'status', '--porcelain');

    const measured = await measure(dir);
    expect(measured).toEqual({ tree: measured.tree, configDigest: DIGEST, configFile: 'e2e.config.ts', settled: new Map(), missing: 'no run has recorded the working tree yet' });
    // Nothing under the output, not even what a commit holds there.
    expect(filesIn(dir, measured.tree)).toEqual(['.gitignore', 'src/app.ts', 'staged.ts', 'untracked.ts']);
    expect(runGit(dir, 'show', `${measured.tree}:src/app.ts`)).toBe('two');
    expect(runGit(dir, 'status', '--porcelain')).toBe(status);
  });

  it('records an edit of the same size made in the second the index was written', async () => {
    const dir = tempDir();
    initRepo(dir);
    const file = path.join(dir, 'src', 'app.ts');
    const second = () => Math.floor(statSync(file).mtimeMs / 1000);
    // Until the file is staged and edited within one second: only then are its size and time what the index holds. One git call a try, so a loaded machine still fits a try in a second.
    commitFiles(dir, { 'src/app.ts': 'export const version = 0;\n' });
    let sameSecond = false;
    for (let version = 1; version < 100 && !sameSecond; version += 2) {
      writeFileSync(file, `export const version = ${version % 9};\n`);
      runGit(dir, 'add', 'src/app.ts');
      const committed = second();
      writeFileSync(file, `export const version = ${(version + 1) % 9};\n`);
      sameSecond = second() === committed;
    }
    expect(sameSecond).toBe(true);
    await sleep(1100);
    const measured = await measure(dir);
    expect(runGit(dir, 'show', `${measured.tree}:src/app.ts`)).toBe(readFileSync(file, 'utf8').trim());
  });

  it('records the whole repository from a project in a subdirectory, its output left out, and a repository with no commit', async () => {
    const dir = tempDir();
    runGit(dir, 'init', '--quiet');
    const project = path.join(dir, 'apps', 'web');
    mkdirSync(path.join(project, '.e2e', 'cache'), { recursive: true });
    writeFileSync(path.join(project, 'page.ts'), 'page\n');
    writeFileSync(path.join(project, '.e2e', 'report.json'), '{}\n');
    writeFileSync(path.join(project, '.e2e', 'cache', 'entry.json'), '{}\n');
    writeFileSync(path.join(dir, 'shared.ts'), 'shared\n');
    const first = await measure(project);
    expect(filesIn(dir, first.tree)).toEqual(['apps/web/page.ts', 'shared.ts']);

    writeFileSync(path.join(dir, 'shared.ts'), 'edited\n');
    expect((await measure(project)).tree).not.toBe(first.tree);
  });

  it('records a sparse checkout, a file outside its cone included', async () => {
    const dir = tempDir();
    initRepo(dir);
    commitFiles(dir, { 'apps/web/page.ts': 'page\n', 'apps/api/server.ts': 'server\n' });
    runGit(dir, 'sparse-checkout', 'set', '--cone', 'apps/web');
    mkdirSync(path.join(dir, 'apps', 'api'), { recursive: true });
    writeFileSync(path.join(dir, 'apps', 'api', 'notes.txt'), 'outside the cone\n');
    const measured = await measure(dir);
    expect(filesIn(dir, measured.tree)).toEqual(['apps/api/notes.txt', 'apps/api/server.ts', 'apps/web/page.ts', 'file.txt']);
  });

  it('reads the record a run wrote, and has none when the file is missing or is not one', async () => {
    const dir = tempDir();
    initRepo(dir);
    const { tree } = await measure(dir);
    const entry = { testId: 'test', tree };
    const record = { schemaVersion: 'since-last-run-1', configDigest: DIGEST, configFile: 'e2e.config.ts', settled: { result: entry } };
    writeRecord(dir, JSON.stringify(record));
    expect(await measure(dir)).toMatchObject({ settled: new Map([['result', entry]]), missing: undefined });

    // A pass under another config that shares the output says nothing of this one.
    // The digest leaves out what two config files may differ by, so the file counts too, and so does having none.
    for (const other of [{ configDigest: 'e'.repeat(64) }, { configFile: 'e2e.narrow.config.ts' }, { configFile: undefined }]) {
      writeRecord(dir, JSON.stringify({ ...record, ...other }));
      expect(await measure(dir), JSON.stringify(other)).toMatchObject({ settled: new Map(), missing: "the last run's record is of another config" });
    }

    for (const content of [
      'not json',
      JSON.stringify({ ...record, schemaVersion: 'since-last-run-2' }),
      JSON.stringify({ ...record, configDigest: undefined }),
      JSON.stringify({ ...record, settled: ['result'] }),
      JSON.stringify({ ...record, settled: { result: { ...entry, tree: '--help' } } }),
      JSON.stringify({ ...record, settled: { result: { testId: 'test' } } }),
      JSON.stringify({ ...record, settled: { result: 'test' } }),
      // As strict as the schema: a digest that is not one, an empty test id, a key the schema does not name.
      JSON.stringify({ ...record, configDigest: 'main' }),
      JSON.stringify({ ...record, configFile: '' }),
      JSON.stringify({ ...record, settled: { result: { ...entry, testId: '' } } }),
      JSON.stringify({ ...record, settled: { result: { ...entry, extra: 1 } } }),
      JSON.stringify({ ...record, extra: 1 }),
    ]) {
      writeRecord(dir, content);
      expect(await measure(dir)).toMatchObject({ settled: new Map(), missing: "the last run's record is not a since-last-run-1 document" });
    }
  });

  describe('where git cannot record', () => {
    const outside: string[] = [];
    afterEach(() => {
      for (const dir of outside.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    it('is SINCE_LAST_RUN_UNAVAILABLE outside a git repository', async () => {
      const dir = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'e2e-no-git-'));
      outside.push(dir);
      await expect(measure(dir)).rejects.toMatchObject({
        code: 'SINCE_LAST_RUN_UNAVAILABLE',
        category: 'configuration',
        message: expect.stringMatching(/^--since-last-run could not record the working tree in a git repository: git rev-parse: not a git repository/u),
      });
    });

    it('says what git refused inside a repository, past a warning it wrote first, and that it ran out of time', async () => {
      const dir = tempDir();
      initRepo(dir);
      mkdirSync(path.join(dir, 'nested'));
      // A nested repository with no commit is one thing `git add` refuses; the line-ending warning for `file.txt` comes before it.
      runGit(path.join(dir, 'nested'), 'init', '--quiet');
      runGit(dir, 'config', 'core.autocrlf', 'true');
      writeFileSync(path.join(dir, 'file.txt'), 'two\n');
      await expect(measure(dir)).rejects.toMatchObject({
        code: 'SINCE_LAST_RUN_UNAVAILABLE',
        message: expect.stringMatching(/^--since-last-run could not record the working tree in a git repository: git add: 'nested\/' does not have a commit checked out/u),
      });
      runGit(dir, 'config', '--unset', 'core.autocrlf');
      rmSync(path.join(dir, 'nested'), { recursive: true });
      await expect(measure(dir, live(), 0)).rejects.toMatchObject({ code: 'SINCE_LAST_RUN_UNAVAILABLE', message: expect.stringContaining('git did not answer within') });
    });

    it('is INTERRUPTED once the run is', async () => {
      const dir = tempDir();
      initRepo(dir);
      const controller = new AbortController();
      controller.abort();
      await expect(measure(dir, controller.signal)).rejects.toMatchObject({ code: 'INTERRUPTED', message: 'interrupted while recording the working tree for --since-last-run' });
    });
  });
});

const idOf = (testId: string, target = 'web') => resultId(testId, target, 'default');

/** A record settling each `[testId, tree]`, or `[testId, tree, target]`, as agent `default`, on `web` unless given. */
function settledOf(...entries: readonly (readonly [string, string, string?])[]): SettledTests {
  return new Map(entries.map(([testId, tree, target]) => [idOf(testId, target), { testId, tree }]));
}

const candidate = (id: string): TestFilterCandidate => ({ id, file: 'tests/a.e2e.ts', titlePath: [id], tags: [] });
const pair = (id: string, target = 'web', disposition = 'run'): TestTargetPair => ({ test: { id, kind: 'test' }, target: { name: target }, agent: 'default', disposition }) as unknown as TestTargetPair;

describe('unchangedSinceLastRun', () => {
  const NOW = 'c'.repeat(40);
  const OLD = 'a'.repeat(40);
  const unchanged = (ids: readonly string[], pairs: readonly TestTargetPair[], settled: SettledTests) =>
    unchangedSinceLastRun(ids.map(candidate), pairs, { tree: NOW, configDigest: DIGEST, configFile: 'e2e.config.ts', settled, missing: undefined }).map((test) => test.id);

  it('leaves out only what passed against the working tree as it is: not a test on another tree, and not one the record does not hold', () => {
    const ids = ['same', 'old', 'new'];
    expect(unchanged(ids, ids.map((id) => pair(id)), settledOf(['same', NOW], ['old', OLD]))).toEqual(['same']);
    expect(unchanged(ids, ids.map((id) => pair(id)), new Map())).toEqual([]);
  });

  it('counts a test only when every target it runs on settled it against the working tree', () => {
    const pairs = [pair('both'), pair('both', 'mobile'), pair('one'), pair('one', 'mobile'), pair('split'), pair('split', 'mobile'), pair('skipped'), pair('skipped', 'mobile', 'skip')];
    const settled = settledOf(['both', NOW], ['both', NOW, 'mobile'], ['one', NOW], ['split', NOW], ['split', OLD, 'mobile'], ['skipped', NOW]);
    // A target the selection does not run the test on has no say.
    expect(unchanged(['both', 'one', 'split', 'skipped'], pairs, settled)).toEqual(['both', 'skipped']);
  });
});

describe('recordSinceLastRun', () => {
  const HEAD = 'c'.repeat(40);
  const OLD = 'a'.repeat(40);
  type Row = Record<string, unknown>;
  interface Written {
    readonly schemaVersion: string;
    readonly configDigest: string;
    readonly settled: Record<string, { readonly testId: string; readonly tree: string }>;
  }
  /** A report whose results each name a test by `id`, on `web` as agent `default`, selected, unless a result says otherwise. */
  function report(results: readonly Row[], errors: readonly Row[] = []): Report1Document {
    const rows = results.map((result) => ({ testId: result['id'], kind: 'test', titlePath: [result['id']], file: 'tests/a.e2e.ts', targetId: 'web', agent: 'default', selected: true, attempts: [], ...result }));
    return { schemaVersion: 'report-1', run: { results: rows, errors, serialGroups: [] } } as unknown as Report1Document;
  }
  const measured = (settled?: SettledTests): SinceLastRun => ({ tree: HEAD, configDigest: DIGEST, configFile: 'e2e.config.ts', settled: settled ?? new Map(), missing: settled === undefined ? 'none' : undefined });
  /** A run that owes nothing its report does not say. */
  const NOTHING_MORE = { pairs: [], failedSkips: new Set<string>() };
  const leftOut = (id: string, skip: Row): Row => ({ id, status: 'skipped', selected: false, skip });
  const read = (recordPath: string) => JSON.parse(readFileSync(recordPath, 'utf8')) as Written;
  /** The tree each test is settled against once a run with the flag reported `results`, by test id; a `[mobile]` suffix for that target. */
  async function after(before: SettledTests | undefined, results: readonly Row[], collected: readonly string[], errors: readonly Row[] = [], owes: Parameters<typeof recordSinceLastRun>[4] = NOTHING_MORE): Promise<Record<string, string>> {
    const recordPath = path.join(tempDir(), 'since-last-run.json');
    await recordSinceLastRun(recordPath, measured(before), report(results, errors), new Set(collected), owes);
    const names = new Map(['web', 'mobile'].flatMap((target) => collected.map((testId) => [idOf(testId, target), target === 'web' ? testId : `${testId}[${target}]`] as const)));
    return Object.fromEntries(Object.entries(read(recordPath).settled).map(([id, { tree }]) => [names.get(id) ?? id, tree]));
  }

  it('settles a test that passed, a retry included, or skipped itself, against the working tree, and no test that did not', async () => {
    const results = [
      { id: 'passed', status: 'passed' },
      { id: 'flaky', status: 'flaky' },
      { id: 'failed', status: 'failed' },
      { id: 'timed-out', status: 'timed-out' },
      { id: 'interrupted', status: 'interrupted' },
      { id: 'skipped', status: 'skipped', skip: { cause: 'explicit', reason: 'later' } },
      { id: 'unreached', status: 'skipped', skip: { cause: 'failure-limit', reason: 'stopped' } },
      { id: 'setup', kind: 'setup', status: 'passed' },
    ];
    const ids = results.map((result) => result.id);
    expect(await after(undefined, results, ids)).toEqual({ passed: HEAD, flaky: HEAD, skipped: HEAD });
    // One that was settled and did not pass now is settled no more.
    expect(await after(settledOf(...ids.map((id) => [id, OLD] as const)), results, ids)).toEqual({ passed: HEAD, flaky: HEAD, skipped: HEAD, setup: OLD });
  });

  it('keeps the tree of a test the run did not select, and drops one collection no longer finds', async () => {
    const before = settledOf(['unchanged', HEAD], ['grepped', OLD], ['absent', OLD], ['other-target', OLD, 'mobile'], ['deleted', OLD]);
    const results = [
      leftOut('unchanged', { cause: 'filtered', filter: 'since-last-run', reason: 'no file changed since the test last passed' }),
      leftOut('grepped', { cause: 'filtered', reason: 'title does not match --grep' }),
      // Left out without ever being seen to pass: settled by nothing.
      leftOut('unsettled', { cause: 'filtered', reason: 'title does not match --grep' }),
    ];
    expect(await after(before, results, ['unchanged', 'grepped', 'absent', 'other-target', 'unsettled'])).toEqual({ unchanged: HEAD, grepped: OLD, absent: OLD, 'other-target[mobile]': OLD });
  });

  it('settles no test a repeat failed, a failed hook covers, or its platform or target no longer runs', async () => {
    const results = [
      { id: 'repeated', status: 'passed', repeat: 0 },
      { id: 'repeated', status: 'failed', repeat: 1 },
      { id: 'hooked', status: 'passed' },
      { id: 'elsewhere', status: 'passed', file: 'tests/b.e2e.ts' },
      leftOut('off-platform', { cause: 'platform-unavailable', reason: 'web only' }),
      leftOut('off-target', { cause: 'target-unavailable', reason: 'test declares targets [clean]' }),
    ];
    const hook = { phase: 'afterAll', scope: { file: 'tests/a.e2e.ts', targetId: 'web', titlePath: [] } };
    const ids = ['repeated', 'hooked', 'elsewhere', 'off-platform', 'off-target'];
    expect(await after(settledOf(...ids.map((id) => [id, OLD] as const)), results, ids, [hook])).toEqual({ elsewhere: HEAD });
  });


  it('settles no test that starts from the session of a setup the run owes, and none that skipped itself after a failure the run failed for', async () => {
    const results = [
      { id: 'seed', kind: 'setup', status: 'passed', file: 'tests/auth.setup.e2e.ts' },
      { id: 'consumer', status: 'passed' },
      { id: 'other-session', status: 'passed' },
      { id: 'plain', status: 'passed' },
      { id: 'skipped-after-failure', status: 'skipped', skip: { cause: 'explicit', reason: 'gave up' } },
      { id: 'skipped', status: 'skipped', skip: { cause: 'explicit', reason: 'not here' } },
    ];
    // The setup's `afterAll` threw: its own test passed, and so did the test that used the session.
    const hook = { phase: 'afterAll', scope: { file: 'tests/auth.setup.e2e.ts', targetId: 'web', titlePath: [] } };
    const setup = (id: string, sessions: readonly string[]): TestTargetPair => ({ test: { id, kind: 'setup', sessions }, target: { name: 'web' }, agent: 'default', disposition: 'run', options: {} }) as unknown as TestTargetPair;
    const consumer = (id: string, session?: string): TestTargetPair => ({ test: { id, kind: 'test', sessions: [] }, target: { name: 'web' }, agent: 'default', disposition: 'run', options: { session } }) as unknown as TestTargetPair;
    const pairs = [setup('seed', ['seeded']), setup('clean', ['other']), consumer('consumer', 'seeded'), consumer('other-session', 'other'), consumer('plain')];
    const ids = results.map((result) => result.id);
    expect(await after(undefined, results, ids, [hook], { pairs, failedSkips: new Set([idOf('skipped-after-failure')]) })).toEqual({ 'other-session': HEAD, plain: HEAD, skipped: HEAD });

    // A run without the flag takes the same tests out of a record.
    const recordPath = path.join(tempDir(), 'since-last-run.json');
    writeFileSync(recordPath, JSON.stringify({ schemaVersion: 'since-last-run-1', configDigest: DIGEST, settled: Object.fromEntries(ids.map((id) => [idOf(id), { testId: id, tree: OLD }])) }));
    await recordSinceLastRun(recordPath, undefined, report(results, [hook]), new Set(), { pairs, failedSkips: new Set([idOf('skipped-after-failure')]) });
    expect(Object.values(read(recordPath).settled).map((entry) => entry.testId).toSorted()).toEqual(['other-session', 'plain', 'skipped']);
  });

  it('settles no test of a run that ended with an error no result carries, and none whose cleanup failed after it passed', async () => {
    const passed = [{ id: 'a', status: 'passed' }, { id: 'b', status: 'passed' }, { id: 'skipped', status: 'skipped', skip: { cause: 'explicit', reason: 'not here' } }];
    const ids = passed.map((result) => result.id);
    const before = settledOf(...ids.map((id) => [id, OLD] as const), ['unselected', OLD]);
    // A rejection nothing awaited names no test: every test the run selected is owed a run, and one it did not select keeps its tree.
    const stray = { code: 'UNHANDLED_REJECTION' };
    expect(await after(before, passed, [...ids, 'unselected'], [stray])).toEqual({ unselected: OLD });
    // A failed hook is placed by its scope, so it owes only the test it covers: `b`, moved to the hook's file.
    const hook = { phase: 'afterAll', scope: { file: 'tests/b.e2e.ts', targetId: 'web', titlePath: [] } };
    const scoped = passed.map((result) => (result.id === 'b' ? { ...result, file: 'tests/b.e2e.ts' } : result));
    expect(await after(before, scoped, [...ids, 'unselected'], [hook])).toEqual({ a: HEAD, skipped: HEAD, unselected: OLD });

    const cleanup = (state: string) => [{ cleanup: state }];
    const results = [
      { id: 'a', status: 'passed', attempts: cleanup('failed') },
      { id: 'b', status: 'passed', attempts: cleanup('complete') },
      { id: 'member', status: 'passed', serialGroupId: 'group' },
      { id: 'other-member', status: 'passed', serialGroupId: 'clean-group' },
    ];
    const groups = [{ id: 'group', attempts: cleanup('failed') }, { id: 'clean-group', attempts: cleanup('complete') }];
    const document = report(results);
    const recordPath = path.join(tempDir(), 'since-last-run.json');
    await recordSinceLastRun(recordPath, measured(), { ...document, run: { ...document.run, serialGroups: groups } } as unknown as Report1Document, new Set(results.map((result) => result.id)), NOTHING_MORE);
    expect(Object.values(read(recordPath).settled).map((entry) => entry.testId).toSorted()).toEqual(['b', 'other-member']);

    // A run without the flag takes the same tests out of a record.
    const unflagged = path.join(tempDir(), 'since-last-run.json');
    writeFileSync(unflagged, JSON.stringify({ schemaVersion: 'since-last-run-1', configDigest: DIGEST, settled: Object.fromEntries([...ids, 'unselected'].map((id) => [idOf(id), { testId: id, tree: OLD }])) }));
    await recordSinceLastRun(unflagged, undefined, report(passed, [stray]), new Set(), NOTHING_MORE);
    expect(Object.values(read(unflagged).settled).map((entry) => entry.testId)).toEqual(['unselected']);
  });

  it('owes a run to the tests of a setup whose cleanup failed, to a selected test the run left no result for, and to none the time limit did not cut', async () => {
    const selected = (id: string, kind: 'test' | 'setup', more: Record<string, unknown> = {}): TestTargetPair =>
      ({ test: { id, kind, sessions: [] }, target: { name: 'web' }, agent: 'default', disposition: 'run', options: {}, ...more }) as unknown as TestTargetPair;
    const pairs = [
      { ...selected('seed', 'setup'), test: { id: 'seed', kind: 'setup', sessions: ['seeded'] } } as unknown as TestTargetPair,
      selected('consumer', 'test', { options: { session: 'seeded' } }),
      selected('plain', 'test'),
      selected('unreported', 'test'),
      selected('filtered', 'test', { disposition: 'filtered' }),
    ];
    // The setup saved its session and passed, then its cleanup failed.
    const results = [
      { id: 'seed', kind: 'setup', status: 'passed', attempts: [{ cleanup: 'failed' }] },
      { id: 'consumer', status: 'passed' },
      { id: 'plain', status: 'passed' },
    ];
    const ids = ['consumer', 'plain', 'unreported', 'filtered'];
    const before = settledOf(...ids.map((id) => [id, OLD] as const));
    expect(await after(before, results, ids, [], { pairs, failedSkips: new Set() })).toEqual({ plain: HEAD, filtered: OLD });

    // An engine that failed to prepare left no result: a plain run still takes the tests it selected out of the record.
    const recordPath = path.join(tempDir(), 'since-last-run.json');
    writeFileSync(recordPath, JSON.stringify({ schemaVersion: 'since-last-run-1', configDigest: DIGEST, settled: Object.fromEntries(ids.map((id) => [idOf(id), { testId: id, tree: OLD }])) }));
    await recordSinceLastRun(recordPath, undefined, report([], [{ code: 'ENGINE_FAILURE' }]), new Set(), { pairs, failedSkips: new Set() });
    expect(Object.values(read(recordPath).settled).map((entry) => entry.testId)).toEqual(['filtered']);

    // The time limit is carried by the results it cut or never reached: the tests that passed before it stay settled.
    const cut = [{ id: 'a', status: 'passed' }, { id: 'b', status: 'interrupted' }, { id: 'c', status: 'skipped', skip: { cause: 'time-limit', reason: 'stopped' } }];
    expect(await after(undefined, cut, ['a', 'b', 'c'], [{ code: 'RUN_TIMEOUT' }])).toEqual({ a: HEAD });
  });

  it('writes what a run with the flag settled, sorted by result id, as the since-last-run-1 document the schema describes', async () => {
    const recordPath = path.join(tempDir(), 'out', 'since-last-run.json');
    await recordSinceLastRun(recordPath, measured(), report([{ id: 'b', status: 'passed' }, { id: 'a', status: 'passed' }]), new Set(['a', 'b']), NOTHING_MORE);
    const written = read(recordPath);
    expect(written).toEqual({ schemaVersion: 'since-last-run-1', configDigest: DIGEST, configFile: 'e2e.config.ts', settled: { [idOf('a')]: { testId: 'a', tree: HEAD }, [idOf('b')]: { testId: 'b', tree: HEAD } } });
    expect(Object.keys(written.settled)).toEqual([idOf('a'), idOf('b')].toSorted());
    const schema = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', '..', 'schema', 'since-last-run-v1.schema.json'), 'utf8')) as Record<string, unknown>;
    expect(new Ajv2020({ strict: false }).compile(schema)(written)).toBe(true);
  });

  it('takes the tests a run without the flag saw fail or did not reach out of the record, and settles none it saw pass', async () => {
    const recordPath = path.join(tempDir(), 'since-last-run.json');
    const settled = Object.fromEntries(['a', 'b', 'c'].map((id) => [idOf(id), { testId: id, tree: OLD }]));
    writeFileSync(recordPath, JSON.stringify({ schemaVersion: 'since-last-run-1', configDigest: DIGEST, settled }));
    const results = [{ id: 'a', status: 'failed' }, { id: 'b', status: 'passed' }, { id: 'c', status: 'skipped', skip: { cause: 'failure-limit', reason: 'stopped' } }, { id: 'd', status: 'passed' }];
    await recordSinceLastRun(recordPath, undefined, report(results), new Set(), NOTHING_MORE);
    expect(read(recordPath)).toEqual({ schemaVersion: 'since-last-run-1', configDigest: DIGEST, settled: { [idOf('b')]: settled[idOf('b')] } });

    // No record, or nothing it settles failed: no file is written.
    const none = path.join(tempDir(), 'since-last-run.json');
    await recordSinceLastRun(none, undefined, report([{ id: 'a', status: 'failed' }]), new Set(), NOTHING_MORE);
    expect(() => readFileSync(none)).toThrow();
  });
});
