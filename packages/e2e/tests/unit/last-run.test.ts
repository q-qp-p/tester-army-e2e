import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import type { Report1Document } from '../../src/report/build.ts';
import { carryForward, fileDurationKey, lastFailedIds, previousFileDurations, readLastRun, readWithReruns, reportArtifactPaths, retainCollectedHistory } from '../../src/run/last-run.ts';

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function reportFile(content: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-last-run-'));
  tempRoots.push(dir);
  const file = path.join(dir, 'report.json');
  writeFileSync(file, content, 'utf8');
  return file;
}

type Row = Record<string, unknown>;

function document(results: readonly Row[], errors: readonly Row[] = [], run: Row = {}): Report1Document {
  const row = (result: Row): Row => ({
    testId: result['id'],
    titlePath: [result['id']],
    file: 'tests/a.e2e.ts',
    targetId: 'web',
    agent: 'default',
    selected: true,
    attempts: [],
    ...result,
  });
  const carried = run['carried'] as { results: Row[]; serialGroups?: Row[]; errors?: Row[] } | undefined;
  return {
    schemaVersion: 'report-1',
    run: {
      results: results.map(row),
      errors,
      serialGroups: [],
      targets: [{ id: 'web' }, { id: 'mobile' }],
      ...run,
      ...(carried === undefined ? {} : { carried: { serialGroups: [], errors: [], ...carried, results: carried.results.map(row) } }),
    },
  } as unknown as Report1Document;
}

function report(results: readonly Row[], errors: readonly Row[] = [], run: Row = {}): string {
  return JSON.stringify(document(results, errors, run));
}

const leftOut = (id: string, reason = 'title does not match --grep'): Row => ({ id, status: 'skipped', selected: false, skip: { cause: 'filtered', reason } });

const idOf = (testId: string) => resultId(testId, 'web', 'default');
const readLastFailed = async (file: string): Promise<ReadonlySet<string>> => lastFailedIds(await readLastRun(file));

describe('readWithReruns', () => {
  const lastRun = document([{ id: 'a', status: 'failed' }], [], { id: 'run-2' });
  const foldable = { id: 'run-2', project: { id: 'p' }, startedAt: '2026-11-23T00:00:00.000Z', durationMs: 1, usage: Object.fromEntries(['maxAgentContextBytes', 'maxLedgerBytes', 'maxObservationBytes', 'artifactBytes', 'downloads', 'events', 'modelTokens', 'maxModelCallsInStep', 'maxActionStepsInStep'].map((field) => [field, 0])) };

  it('reads the whole run only when it is a report of the same run as report.json', async () => {
    const same = reportFile(report([{ id: 'a', status: 'failed', repeat: 0 }, { id: 'b', status: 'passed', repeat: 0 }], [], foldable));
    expect((await readWithReruns(same, lastRun))?.run.results.map((result) => result.testId)).toEqual(['a', 'b']);
    expect(await readWithReruns(reportFile(report([{ id: 'b', status: 'passed', repeat: 0 }], [], { ...foldable, id: 'run-1' })), lastRun)).toBeUndefined();
  });

  it('is no history when the file is missing, unreadable, or not a report', async () => {
    const missing = path.join(path.dirname(reportFile('{}')), 'absent.json');
    expect(await readWithReruns(missing, lastRun)).toBeUndefined();
    expect(await readWithReruns(reportFile('{ not json'), lastRun)).toBeUndefined();
    expect(await readWithReruns(reportFile(JSON.stringify({ schemaVersion: 'report-1', run: { id: 'run-2' } })), lastRun)).toBeUndefined();
    const memberless = { ...foldable, serialGroups: [{ id: 'g', repeat: 0, attempts: [{ artifacts: [] }] }] };
    expect(await readWithReruns(reportFile(report([{ id: 'a', status: 'failed', repeat: 0 }], [], memberless)), lastRun)).toBeUndefined();
    expect(await readWithReruns(reportFile(report([{ id: 'a', status: 'failed', repeat: 0 }], [], { id: 'run-2' })), lastRun)).toBeUndefined();
  });
});

describe('readLastRun and lastFailedIds', () => {
  it('collects the ids of the results that did not pass or that the run never carried out', async () => {
    const ids = await readLastFailed(
      reportFile(
        report([
          { id: 'passed', status: 'passed' },
          { id: 'flaky', status: 'flaky' },
          { id: 'failed', status: 'failed' },
          { id: 'timed-out', status: 'timed-out' },
          { id: 'interrupted', status: 'interrupted' },
          { id: 'explicit', status: 'skipped', skip: { cause: 'explicit', reason: 'later' } },
          { id: 'filtered', status: 'skipped', skip: { cause: 'filtered', reason: 'tag filter did not match' } },
          { id: 'setup-failed', status: 'skipped', skip: { cause: 'setup-failed', reason: 'setup for session "user" failed' } },
          { id: 'limit', status: 'skipped', skip: { cause: 'failure-limit', reason: 'the run stopped at its failure limit' } },
          { id: 'no-skip', status: 'skipped' },
        ]),
      ),
    );
    expect([...ids]).toEqual(['failed', 'timed-out', 'interrupted', 'setup-failed', 'limit'].map(idOf));
  });

  it('is empty when every result passed, and names a test once however many of its repeats failed', async () => {
    expect((await readLastFailed(reportFile(report([{ id: 'a', status: 'passed' }])))).size).toBe(0);
    const repeated = await readLastFailed(
      reportFile(report([{ id: 'a', status: 'passed', repeat: 0 }, { id: 'a', status: 'failed', repeat: 1 }, { id: 'a', status: 'failed', repeat: 2 }])),
    );
    expect([...repeated]).toEqual([idOf('a')]);
  });

  it('names every selected test in the scope of a failed suite hook, and nothing outside it', async () => {
    const results = [
      { id: 'in-scope', titlePath: ['teardown', 'in-scope'], status: 'passed' },
      { id: 'nested', titlePath: ['teardown', 'inner', 'nested'], status: 'passed' },
      { id: 'prefix-sibling', titlePath: ['teardown-other', 'prefix-sibling'], status: 'passed' },
      { id: 'separator-sibling', titlePath: ['teardown \u203a inner', 'separator-sibling'], status: 'passed' },
      { id: 'file-scope', titlePath: ['file-scope'], status: 'passed' },
      { id: 'other-file', file: 'tests/b.e2e.ts', titlePath: ['teardown', 'other-file'], status: 'passed' },
      { id: 'other-target', targetId: 'mobile', titlePath: ['teardown', 'other-target'], status: 'passed' },
      { id: 'unselected', titlePath: ['teardown', 'unselected'], status: 'skipped', selected: false, skip: { cause: 'filtered', reason: 'grep' } },
    ];
    const scope = { file: 'tests/a.e2e.ts', targetId: 'web', titlePath: ['teardown'] };
    const afterAll = { code: 'HOOK_FAILED', phase: 'afterAll', scopeId: 'teardown', scope };
    expect([...(await readLastFailed(reportFile(report(results, [afterAll]))))]).toEqual(['in-scope', 'nested'].map(idOf));

    const fileScope = { ...afterAll, phase: 'beforeAll', scopeId: 'file', scope: { ...scope, titlePath: [] } };
    expect([...(await readLastFailed(reportFile(report(results, [fileScope]))))]).toEqual(
      ['in-scope', 'nested', 'prefix-sibling', 'separator-sibling', 'file-scope'].map(idOf),
    );

    const cleanup = { code: 'CLEANUP_TIMEOUT', phase: 'cleanup' };
    expect((await readLastFailed(reportFile(report(results, [cleanup])))).size).toBe(0);
  });

  it('names every selected test for a failed suite hook whose scope the report does not say', async () => {
    const results = [
      { id: 'a', status: 'passed' },
      { id: 'b', file: 'tests/b.e2e.ts', status: 'passed' },
      { id: 'unselected', status: 'skipped', selected: false, skip: { cause: 'filtered', reason: 'grep' } },
      { id: 'legacy', status: 'passed', selected: undefined },
    ];
    const unscoped = { code: 'HOOK_FAILED', phase: 'afterAll', scopeId: 'file' };
    expect([...(await readLastFailed(reportFile(report(results, [unscoped]))))]).toEqual(['a', 'b', 'legacy'].map(idOf));
  });

  it('names every selected test after a rejection no test carries, but no setup, which would bring in consumers the run left out', async () => {
    const results = [{ id: 'sign in', kind: 'setup', status: 'passed' }, { id: 'a', status: 'passed' }, { id: 'b', file: 'tests/b.e2e.ts', status: 'failed' }, leftOut('unselected')];
    expect([...(await readLastFailed(reportFile(report(results, [{ code: 'UNHANDLED_REJECTION' }]))))]).toEqual(['a', 'b'].map(idOf));
  });

  it('is NO_LAST_RUN when no report exists, with the path and the way out', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-last-run-'));
    tempRoots.push(dir);
    const missing = path.join(dir, 'report.json');
    await expect(readLastRun(missing)).rejects.toMatchObject({
      code: 'NO_LAST_RUN',
      category: 'configuration',
      message: `--last-failed needs the report of a previous run, and none is at ${missing}; run once without the flag first`,
    });
  });

  it('is NO_LAST_RUN when the file is not JSON or not a report-1 document', async () => {
    await expect(readLastRun(reportFile('{'))).rejects.toMatchObject({
      code: 'NO_LAST_RUN',
      message: expect.stringMatching(/^--last-failed found no report in .*report\.json: /u),
    });
    for (const content of [
      'null',
      '{"schemaVersion":"report-2","run":{"results":[]}}',
      '{"schemaVersion":"report-1","run":{}}',
      '{"schemaVersion":"report-1","run":{"results":[null]}}',
      '{"schemaVersion":"report-1","run":{"results":[{"id":"a","status":"skipped","skip":"later"}]}}',
      '{"schemaVersion":"report-1","run":{"results":[],"errors":[]}}',
      '{"schemaVersion":"report-1","run":{"results":[],"errors":[{"phase":1}],"serialGroups":[]}}',
      '{"schemaVersion":"report-1","run":{"results":[],"errors":[{"phase":"afterAll","scope":{"file":"a.e2e.ts","targetId":"web"}}],"serialGroups":[]}}',
      '{"schemaVersion":"report-1","run":{"results":[{"id":"a","status":"passed","file":"a.e2e.ts","titlePath":["a"]}],"errors":[],"serialGroups":[]}}',
      '{"schemaVersion":"report-1","run":{"results":[{"id":"a","status":"passed","file":"a.e2e.ts","titlePath":["a"],"attempts":[{"artifacts":[null]}]}],"errors":[],"serialGroups":[]}}',
      '{"schemaVersion":"report-1","run":{"results":[{"id":"a","status":"passed","file":"a.e2e.ts","titlePath":["a"],"attempts":[{"artifacts":[{"path":1}]}]}],"errors":[],"serialGroups":[]}}',
      '{"schemaVersion":"report-1","run":{"results":[],"errors":[],"serialGroups":[{"id":"g"}]}}',
      '{"schemaVersion":"report-1","run":{"results":[],"errors":[],"serialGroups":[],"carried":{"results":[]}}}',
    ]) {
      await expect(readLastRun(reportFile(content)), content).rejects.toMatchObject({
        code: 'NO_LAST_RUN',
        message: expect.stringMatching(/^--last-failed needs a report-1 document at .*report\.json, which holds something else; run once without the flag to write one$/u),
      });
    }
  });
});

describe('carryForward', () => {
  const carry = (lastRun: Report1Document, current: Report1Document, collected: readonly string[] = [], uncollected: readonly string[] = []) =>
    carryForward(lastRun, current, {
      testIds: new Set([...current.run.results.map((result) => result.testId), ...collected]),
      uncollectedFiles: new Set(uncollected),
      targetIds: new Set(current.run.targets.map((target) => target.id)),
    });
  const failed = (id: string, extra: Row = {}): Row => ({ id, status: 'failed', attempts: [{ artifacts: [{ path: `web/${id}/attempt-0/failure.png` }] }], ...extra });
  const passed = (id: string, extra: Row = {}): Row => ({ id, status: 'passed', attempts: [{ artifacts: [] }], ...extra });
  const carriedIds = (carried: ReturnType<typeof carryForward>) => carried?.results.map((result) => result.testId);
  const scope = { file: 'tests/a.e2e.ts', targetId: 'web', titlePath: ['teardown'] };
  const afterAll = { code: 'HOOK_FAILED', phase: 'afterAll', scopeId: 'teardown', scope };
  const inScope = (status: (id: string, extra?: Row) => Row) => status('in-scope', { titlePath: ['teardown', 'in-scope'] });

  it('carries what the run before owed and another filter left out, as that run reported it', () => {
    const before = document([failed('broken'), { id: 'limit', status: 'skipped', skip: { cause: 'failure-limit', reason: 'stopped' } }, passed('fine')]);
    const carried = carry(before, document([passed('broken'), leftOut('limit'), leftOut('fine', 'did not fail in the last run')]));
    expect(carriedIds(carried)).toEqual(['limit']);
    expect(carried?.results[0]).toEqual(before.run.results[1]);
    expect(carried?.errors).toEqual([]);
    expect(carry(before, document([failed('broken'), passed('limit'), leftOut('fine')]))).toBeUndefined();
  });

  it('keeps a test owed across consecutive reruns until one runs it, and the next --last-failed selects it', () => {
    const first = document([failed('a'), failed('b')]);
    const carriedOnce = carry(first, document([passed('a'), leftOut('b')]));
    expect(carriedIds(carriedOnce)).toEqual(['b']);
    const second = document([passed('a'), leftOut('b')], [], { carried: carriedOnce });
    expect([...lastFailedIds(second)]).toEqual([idOf('b')]);

    expect(carry(second, document([leftOut('a', 'did not fail in the last run'), leftOut('b')]))?.results).toEqual([first.run.results[1]]);
    expect(carry(second, document([leftOut('a'), passed('b')]))).toBeUndefined();
    expect(carry(second, document([leftOut('a')]))).toBeUndefined();
  });

  it('carries a suite hook failure while its scope holds a carried test, and drops it once the scope ran again', () => {
    const before = document([inScope(passed), failed('elsewhere', { file: 'tests/b.e2e.ts' })], [afterAll, { code: 'CLEANUP_TIMEOUT', phase: 'cleanup' }]);
    const narrowed = carry(before, document([leftOut('in-scope'), passed('elsewhere', { file: 'tests/b.e2e.ts' })]));
    expect(carriedIds(narrowed)).toEqual(['in-scope']);
    expect(narrowed?.errors).toEqual([afterAll]);

    const elsewhere = passed('elsewhere', { file: 'tests/b.e2e.ts' });
    expect(carry(before, document([inScope(passed), elsewhere]))).toBeUndefined();
    expect(carry(before, document([inScope(passed), elsewhere], [afterAll]))).toBeUndefined();

    const second = document([leftOut('in-scope'), passed('elsewhere', { file: 'tests/b.e2e.ts' })], [], { carried: narrowed });
    expect(carry(second, document([leftOut('in-scope'), leftOut('elsewhere')]))?.errors).toEqual([afterAll]);
  });

  it('resolves a hook whose scope ran again without it failing, though another filter left part of the scope out', () => {
    const sibling = (status: (id: string, extra?: Row) => Row) => status('sibling', { titlePath: ['teardown', 'sibling'] });
    const before = document([inScope(passed), sibling(passed)], [afterAll]);
    expect(carry(before, document([inScope(passed), leftOut('sibling')]))).toBeUndefined();
    const again = carry(before, document([inScope(passed), leftOut('sibling')], [afterAll]));
    expect(carriedIds(again)).toEqual(['sibling']);
    expect(again?.errors).toEqual([]);
    const limited = { id: 'in-scope', titlePath: ['teardown', 'in-scope'], status: 'skipped', skip: { cause: 'failure-limit', reason: 'stopped' } };
    expect(carry(before, document([limited, leftOut('sibling')]))?.errors).toEqual([afterAll]);
  });

  it('carries a rejection no test carries until every test of its run ran again, and owes none of them twice', () => {
    const stray = { code: 'UNHANDLED_REJECTION', message: 'order was not saved' };
    const first = document([passed('a'), passed('b'), failed('c')], [stray]);
    expect(carry(first, document([passed('a'), passed('b'), passed('c')]))).toBeUndefined();

    const narrowed = carry(first, document([leftOut('a'), leftOut('b'), passed('c')]));
    expect(carriedIds(narrowed)).toEqual(['a', 'b']);
    expect(narrowed?.errors).toEqual([stray]);

    const second = document([leftOut('a'), leftOut('b'), passed('c')], [], { carried: narrowed });
    expect([...lastFailedIds(second)]).toEqual(['a', 'b'].map(idOf));
    const cameBack = document([leftOut('a'), leftOut('b'), passed('c')], [stray], { carried: narrowed });
    expect(carry(cameBack, document([passed('a'), leftOut('b'), leftOut('c')]))?.errors).toEqual([stray]);
    const third = carry(second, document([passed('a'), leftOut('b'), leftOut('c')]));
    expect(carriedIds(third)).toEqual(['b']);
    expect(third?.errors).toEqual([stray]);
    expect(carry(second, document([passed('a'), passed('b'), leftOut('c')]))).toBeUndefined();
  });

  it('carries a test on a target or agent the rerun did not select, while the test and the target are still there', () => {
    const before = document([failed('a'), failed('a', { targetId: 'mobile', id: 'a-mobile', testId: 'a' }), failed('a', { agent: 'other', id: 'a-other', testId: 'a' })]);
    const onWeb = carry(before, document([passed('a')]));
    expect(onWeb?.results.map((result) => [result.targetId, result.agent])).toEqual([
      ['mobile', 'default'],
      ['web', 'other'],
    ]);
    expect(carry(before, document([passed('a'), passed('a', { agent: 'other', id: 'a-other', testId: 'a' })], [], { targets: [{ id: 'web' }] }))).toBeUndefined();
  });

  it('carries a setup whose afterAll failed when the rerun needed none of its sessions, so the report has no row for it', () => {
    const setupScope = { ...afterAll, scopeId: 'file', scope: { file: 'tests/auth.e2e.ts', targetId: 'web', titlePath: [] } };
    const signIn = passed('sign in', { kind: 'setup', file: 'tests/auth.e2e.ts' });
    const before = document([signIn, passed('signed in'), failed('unrelated')], [setupScope]);
    const narrowed = document([leftOut('signed in'), passed('unrelated')]);
    const carried = carry(before, narrowed, ['sign in']);
    expect(carriedIds(carried)).toEqual(['sign in']);
    expect(carried?.errors).toEqual([setupScope]);
    expect(carry(before, narrowed)).toBeUndefined();
  });

  it('carries a test in a file a narrowed rerun found but could not collect, and drops it once the file is gone', () => {
    const before = document([failed('a'), failed('b', { file: 'tests/b.e2e.ts' })]);
    const narrowed = document([passed('a')]);
    expect(carriedIds(carry(before, narrowed, [], ['tests/b.e2e.ts']))).toEqual(['b']);
    expect(carry(before, narrowed)).toBeUndefined();
  });

  it("carries a serial member's group, where its attempts live", () => {
    const group = { id: 'group', attempts: [{ artifacts: [{ path: 'web/group/attempt-0/video.webm' }] }] };
    const before = document([failed('member', { serialGroupId: 'group', attempts: [] }), failed('other')], [], { serialGroups: [group] });
    const carried = carry(before, document([leftOut('member'), passed('other')]));
    expect(carriedIds(carried)).toEqual(['member']);
    expect(carried?.serialGroups).toEqual([group]);
  });

  it('keeps a carried hook failure owed by a member still there once the carried member retires', () => {
    const skippedBySetup = inScope((id, extra) => ({ id, status: 'skipped', skip: { cause: 'setup-failed', reason: 'sign in failed' }, ...extra }));
    const gone = failed('gone', { titlePath: ['teardown', 'gone'] });
    const before = document([skippedBySetup], [], { carried: { results: [gone], errors: [afterAll] } });
    const carried = carry(before, document([leftOut('in-scope')]));
    expect(carriedIds(carried)).toEqual(['in-scope']);
    expect(carried?.errors).toEqual([afterAll]);
  });

  it('names every artifact file a report points at, its carried ones included', () => {
    const group = { id: 'group', attempts: [{ artifacts: [{ path: 'web/group/attempt-0/video.webm' }, { url: 'https://hosted.example/v.mp4' }] }] };
    const carried = { results: [failed('old')], serialGroups: [group] };
    const paths = reportArtifactPaths(document([failed('new'), passed('fine')], [], { carried }));
    expect([...paths].toSorted()).toEqual(['web/group/attempt-0/video.webm', 'web/new/attempt-0/failure.png', 'web/old/attempt-0/failure.png']);
  });

});

describe('retainCollectedHistory', () => {
  const member = (testId: string, status: string, extra: Row = {}): Row => ({ id: `attempt:member:${testId}`, testId, status, steps: [], secondaryErrors: [], ...extra });
  const artifact = (id: string): Row => ({ id, kind: 'screenshot', mediaType: 'image/png', producer: { kind: 'attempt' } });
  const blocked = { skip: { cause: 'serial-predecessor-failed', reason: '"signs in" failed in this group attempt' } };
  const retained = (...attempts: Row[]): Report1Document['run']['serialGroups'][number] | undefined => {
    const last = attempts.at(-1)!;
    const rows = (last['members'] as Row[]).map((entry) => ({ id: entry['testId'], status: entry['status'], serialGroupId: 'group', attempts: [] }));
    const group = { id: 'group', status: last['status'], memberTestIds: rows.map((row) => row.id), attempts };
    const collection = { testIds: new Set(['a']), uncollectedFiles: new Set<string>(), targetIds: new Set(['web']) };
    return retainCollectedHistory(document(rows, [], { serialGroups: [group] }), collection).run.serialGroups[0];
  };

  it("drops a retired member's failure and artifacts, and keeps what the session recorded", () => {
    const group = retained({
      id: 'attempt',
      status: 'failed',
      error: { code: 'ERROR', message: 'failed b' },
      members: [member('a', 'passed'), member('b', 'failed')],
      artifacts: [artifact('attempt:member:b:artifact:0'), artifact('attempt:artifact:0')],
    });
    expect(group).toMatchObject({ status: 'passed', memberTestIds: ['a'], attempts: [{ status: 'passed', artifacts: [{ id: 'attempt:artifact:0' }] }] });
    expect(group?.attempts[0]).not.toHaveProperty('error');
  });

  it('keeps the suite failure when the member that failed before it retires', () => {
    const hook = { code: 'HOOK_FAILED', phase: 'afterAll', message: 'reset failed' };
    const cleanup = { code: 'ERROR', phase: 'cleanup', message: 'close failed' };
    const group = retained({
      id: 'attempt',
      status: 'failed',
      error: { code: 'ERROR', message: 'failed b' },
      secondaryErrors: [hook, cleanup],
      members: [member('a', 'passed'), member('b', 'failed')],
      artifacts: [],
    });
    expect(group).toMatchObject({ status: 'failed', memberTestIds: ['a'], attempts: [{ status: 'failed', error: hook, secondaryErrors: [cleanup] }] });
  });

  it('keeps the group failed when a retry failed on a remaining member after the retired one failed first', () => {
    const group = retained(
      { id: 'first', status: 'failed', error: { code: 'ERROR', message: 'failed b' }, members: [member('a', 'passed'), member('b', 'failed')], artifacts: [] },
      { id: 'retry', status: 'failed', error: { code: 'ERROR', message: 'failed a' }, members: [member('a', 'failed'), member('b', 'skipped', blocked)], artifacts: [] },
    );
    expect(group).toMatchObject({ status: 'failed', attempts: [{ status: 'passed' }, { status: 'failed', error: { message: 'failed a' } }] });
  });

  it('reports the group flaky when a remaining member failed before the attempt only the retired one failed', () => {
    const group = retained(
      { id: 'first', status: 'failed', error: { code: 'ERROR', message: 'failed a' }, members: [member('a', 'failed'), member('b', 'skipped', blocked)], artifacts: [] },
      { id: 'retry', status: 'failed', error: { code: 'ERROR', message: 'failed b' }, members: [member('a', 'passed'), member('b', 'failed')], artifacts: [] },
    );
    expect(group).toMatchObject({ status: 'flaky', attempts: [{ status: 'failed' }, { status: 'passed' }] });
  });

  it('gives a remaining member that passed the recomputed verdict of its group, and leaves the others their own', () => {
    const skippedItself = { skip: { cause: 'explicit', reason: 'not today' } };
    const failedB = { status: 'failed', error: { code: 'ERROR', message: 'failed b' }, artifacts: [] };
    const history = (rows: Row[], attempts: Row[], status = 'failed') => {
      const group = { id: 'group', file: 'tests/a.e2e.ts', targetId: 'web', status, memberTestIds: rows.map((row) => row['id']), attempts };
      const collection = { testIds: new Set(['a', 'c']), uncollectedFiles: new Set<string>(), targetIds: new Set(['web']) };
      const { results, summary } = retainCollectedHistory(document(rows.map((row) => ({ ...row, serialGroupId: 'group' })), [], { serialGroups: [group] }), collection).run;
      return { results: results.map((result) => result.status), summary };
    };
    expect(
      history(
        [{ id: 'a', status: 'passed' }, { id: 'c', status: 'skipped', ...skippedItself }, { id: 'b', status: 'failed' }],
        [
          { ...failedB, id: 'first', error: { code: 'ERROR', message: 'failed a' }, members: [member('a', 'failed'), member('c', 'skipped', blocked), member('b', 'skipped', blocked)] },
          { ...failedB, id: 'retry', members: [member('a', 'passed'), member('c', 'skipped', skippedItself), member('b', 'failed')] },
        ],
      ),
    ).toMatchObject({ results: ['flaky', 'skipped'], summary: { flaky: 1, passed: 0 } });
    expect(
      history(
        [{ id: 'a', status: 'passed' }, { id: 'c', status: 'failed' }, { id: 'b', status: 'skipped', ...blocked }],
        [
          { ...failedB, id: 'first', members: [member('a', 'passed'), member('c', 'passed'), member('b', 'failed')] },
          { ...failedB, id: 'retry', error: { code: 'ERROR', message: 'failed c' }, members: [member('a', 'passed'), member('c', 'failed'), member('b', 'skipped', blocked)] },
        ],
      ),
    ).toMatchObject({ results: ['passed', 'failed'] });
    const settled = { id: 'only', status: 'passed', members: [member('a', 'passed'), member('b', 'passed')], artifacts: [] };
    expect(history([{ id: 'a', status: 'flaky' }, { id: 'b', status: 'passed' }], [settled], 'passed')).toMatchObject({ results: ['flaky'] });
  });

  it('keeps a crash on the attempt while a remaining member never ran because of it', () => {
    const crashed = { skip: { cause: 'infrastructure-unavailable', reason: 'worker crashed' } };
    const attempt = { id: 'attempt', status: 'failed', error: { code: 'WORKER_CRASHED', message: 'worker crashed' }, members: [member('b', 'skipped', crashed), member('a', 'skipped', crashed)], artifacts: [] };
    expect(retained(attempt)).toMatchObject({ status: 'failed', attempts: [{ status: 'failed', error: attempt.error }] });
  });

  it('takes the verdict of a later run that was interrupted, which is no retry', () => {
    const group = retained(
      { id: 'first', status: 'failed', cutRetry: false, error: { code: 'ERROR', message: 'failed b' }, members: [member('a', 'passed'), member('b', 'failed')], artifacts: [] },
      { id: 'rerun', status: 'interrupted', cutRetry: false, members: [member('a', 'interrupted'), member('b', 'skipped')], artifacts: [] },
    );
    expect(group).toMatchObject({ status: 'interrupted' });
  });

  it('takes no verdict from an interrupted retry', () => {
    const group = retained(
      { id: 'first', status: 'failed', error: { code: 'ERROR', message: 'failed b' }, members: [member('a', 'passed'), member('b', 'failed')], artifacts: [] },
      { id: 'retry', status: 'interrupted', members: [member('a', 'passed'), member('b', 'interrupted')], artifacts: [] },
    );
    expect(group).toMatchObject({ status: 'passed', attempts: [{ status: 'passed' }, { status: 'interrupted' }] });
  });

  it('clears a failure an earlier rerun kept for a blocked member once that member retires too', () => {
    const group = retained({ id: 'attempt', status: 'failed', error: { code: 'ERROR', message: 'failed b' }, members: [member('a', 'passed'), member('c', 'skipped', blocked)], artifacts: [] });
    expect(group).toMatchObject({ status: 'passed', attempts: [{ status: 'passed' }] });
    expect(group?.attempts[0]).not.toHaveProperty('error');
  });

  it('keeps an interrupted attempt interrupted when the member it cut retires', () => {
    const group = retained({ id: 'attempt', status: 'interrupted', members: [member('a', 'passed'), member('b', 'interrupted')], artifacts: [] });
    expect(group).toMatchObject({ status: 'interrupted', attempts: [{ status: 'interrupted' }] });
  });

  it('keeps a suite hook failure on the attempt when a member that did not fail retires', () => {
    const error = { code: 'HOOK_FAILED', phase: 'afterAll', message: 'afterAll failed' };
    const group = retained({ id: 'attempt', status: 'failed', error, members: [member('a', 'passed'), member('b', 'passed')], artifacts: [] });
    expect(group).toMatchObject({ status: 'failed', attempts: [{ status: 'failed', error }] });
  });
});

describe('previousFileDurations', () => {
  it('sums every attempt of every result per target and file', async () => {
    const durations = await previousFileDurations(
      reportFile(
        report([
          { id: 'one', status: 'passed', attempts: [{ durationMs: 120, artifacts: [] }, { durationMs: 80, artifacts: [] }] },
          { id: 'two', status: 'passed', attempts: [{ durationMs: 50, artifacts: [] }] },
          { id: 'other', status: 'passed', file: 'tests/b.e2e.ts', attempts: [{ durationMs: 7, artifacts: [] }] },
          { id: 'mobile', status: 'passed', targetId: 'mobile', attempts: [{ durationMs: 9, artifacts: [] }] },
        ]),
      ),
    );
    expect(durations.get(fileDurationKey('web', 'tests/a.e2e.ts'))).toBe(250);
    expect(durations.get(fileDurationKey('web', 'tests/b.e2e.ts'))).toBe(7);
    expect(durations.get(fileDurationKey('mobile', 'tests/a.e2e.ts'))).toBe(9);
  });

  it('times a serial file by its group and leaves a file that never ran untimed', async () => {
    const durations = await previousFileDurations(
      reportFile(
        report(
          [
            { id: 'member', status: 'passed', file: 'tests/serial.e2e.ts' },
            { id: 'skipped', status: 'skipped', file: 'tests/skipped.e2e.ts' },
          ],
          [],
          {
            serialGroups: [
              {
                id: 'group',
                file: 'tests/serial.e2e.ts',
                targetId: 'web',
                status: 'passed',
                attempts: [{ durationMs: 300, artifacts: [], members: [] }],
              },
            ],
          },
        ),
      ),
    );
    expect(durations.get(fileDurationKey('web', 'tests/serial.e2e.ts'))).toBe(300);
    expect(durations.has(fileDurationKey('web', 'tests/skipped.e2e.ts'))).toBe(false);
  });

  it('leaves a file untimed when the run did not carry out all of it, and counts only the first of its repeats', async () => {
    const attempts = [{ durationMs: 100, artifacts: [] }];
    const durations = await previousFileDurations(
      reportFile(
        report([
          { id: 'whole', status: 'passed', file: 'tests/whole.e2e.ts', attempts },
          { id: 'failed', status: 'failed', file: 'tests/whole.e2e.ts', attempts },
          { id: 'ran', status: 'passed', file: 'tests/filtered.e2e.ts', attempts },
          leftOut('filtered', 'title does not match --grep'),
          { id: 'cut', status: 'passed', file: 'tests/cut.e2e.ts', attempts },
          { id: 'never', status: 'skipped', file: 'tests/cut.e2e.ts', skip: { cause: 'failure-limit', reason: 'stopped' } },
          { id: 'stopped', status: 'interrupted', file: 'tests/interrupted.e2e.ts', attempts },
          {
            id: 'retry-cut',
            status: 'failed',
            file: 'tests/retry-cut.e2e.ts',
            attempts: [{ status: 'failed', durationMs: 100, artifacts: [] }, { status: 'interrupted', durationMs: 5, artifacts: [] }],
          },
          { id: 'again-0', status: 'passed', file: 'tests/repeated.e2e.ts', repeat: 0, attempts },
          { id: 'again-1', status: 'passed', file: 'tests/repeated.e2e.ts', repeat: 1, attempts },
        ].map((row) => (row['id'] === 'filtered' ? { ...row, file: 'tests/filtered.e2e.ts' } : row))),
      ),
    );
    expect([...durations]).toEqual([
      [fileDurationKey('web', 'tests/whole.e2e.ts'), 200],
      [fileDurationKey('web', 'tests/repeated.e2e.ts'), 100],
    ]);
  });

  it('times a file whose other tests a platforms or targets list keeps off the target, but not one a filter left out', async () => {
    const attempts = [{ durationMs: 100, artifacts: [] }];
    const durations = await previousFileDurations(
      reportFile(
        report([
          { id: 'common', status: 'passed', file: 'tests/platforms.e2e.ts', attempts },
          { id: 'ios-only', status: 'skipped', selected: false, file: 'tests/platforms.e2e.ts', skip: { cause: 'platform-unavailable', reason: 'test declares platforms [ios]' } },
          { id: 'clean-only', status: 'skipped', selected: false, file: 'tests/platforms.e2e.ts', skip: { cause: 'target-unavailable', reason: 'test declares targets [clean]' } },
          { id: 'grep-ran', status: 'passed', file: 'tests/grep.e2e.ts', attempts },
          { id: 'grep-out', status: 'skipped', selected: false, file: 'tests/grep.e2e.ts', skip: { cause: 'filtered', reason: 'title does not match --grep' } },
        ]),
      ),
    );
    expect([...durations]).toEqual([[fileDurationKey('web', 'tests/platforms.e2e.ts'), 100]]);
  });

  it('is no history, not an error, without a readable report', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-last-run-'));
    tempRoots.push(dir);
    expect((await previousFileDurations(path.join(dir, 'report.json'))).size).toBe(0);
    expect((await previousFileDurations(reportFile('not json'))).size).toBe(0);
  });
});
