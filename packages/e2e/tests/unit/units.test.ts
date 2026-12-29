import { describe, expect, it } from 'vitest';
import type { CollectedFile, CollectedTest, Collection } from '../../src/collect/collect.ts';
import type {
  ResolvedTestOptions,
  Selection,
  TestTargetPair,
} from '../../src/collect/select.ts';
import type { ResolvedTarget } from '../../src/config/project.ts';
import {
  buildWorkPlans,
  failureLimitSkip,
  interruptedInPhase,
  nonRunResult,
  orderWorkPlans,
  plannedSlots,
  timeLimitSkip,
  unstartedResult,
  withWorkerCap,
  type TargetWorkPlan,
} from '../../src/run/units.ts';
import { decodeResult } from '../../src/run/worker/protocol.ts';
import { encodeResult, type ResultRecord } from '../../src/run/records.ts';
import { stubEngine } from '../helpers/fake-engine.ts';

const target: ResolvedTarget = {
  name: 'web',
  index: 0,
  platform: 'web',
  engine: stubEngine('web'),
  appIdentity: 'stub',
  environment: 'test',
  needs: [],
  trace: { mode: 'off', source: 'default' },
  video: { mode: 'off', source: 'default' },
  fullyParallel: false,
  failOnAppError: false,
  tests: ['tests/**/*.e2e.ts'],
  grep: undefined,
  grepInvert: undefined,
};

function makeTest(
  file: string,
  title: string,
  declarationIndex: number,
  overrides: Partial<CollectedTest> = {},
): CollectedTest {
  return {
    kind: 'test',
    title,
    titlePath: [title],
    names: [],
    declarationIndex,
    options: {},
    sessions: [],
    tags: [],
    fn: () => undefined,
    fixtures: [],
    group: undefined,
    mode: 'normal',
    source: undefined,
    file,
    id: `test::${file}::${title}`,
    serialRoot: undefined,
    parallel: { declared: false, ordered: undefined, suiteHooks: false },
    serialId: undefined,
    selected: true,
    screenshotTitleShared: false,
    ...overrides,
  };
}

const defaultOptions: ResolvedTestOptions = {
  timeout: 30_000,
  retries: 0,
  platforms: undefined, targets: undefined,
  session: undefined,
  sessions: [],
  agents: ['default'],
  agentContext: undefined,
  skipReason: undefined,
  expectedFailure: undefined,
  serial: false,
  trace: undefined,
  video: undefined,
  failOnAppError: undefined,
};

function makePair(test: CollectedTest, overrides: Partial<TestTargetPair> = {}): TestTargetPair {
  return { test, target, agent: 'default', repeat: 0, options: defaultOptions, disposition: 'run', skip: undefined, ...overrides };
}

function makeFile(file: string, tests: CollectedTest[]): CollectedFile {
  return {
    file,
    absolutePath: `/project/${file}`,
    registration: { tests: [], hooks: [] },
    tests,
    selected: true,
  };
}

describe('buildWorkPlans', () => {
  it('groups runnable ordinary pairs into per-file units, setups into single-pair units, and omits files with no runnable pairs', () => {
    const setup = makeTest('tests/auth.setup.e2e.ts', 'login', 0, {
      kind: 'setup',
      sessions: ['user'],
    });
    const a1 = makeTest('tests/a.e2e.ts', 'a one', 0);
    const a2 = makeTest('tests/a.e2e.ts', 'a two', 1);
    const b1 = makeTest('tests/b.e2e.ts', 'b one', 0);
    const skipped = makeTest('tests/b.e2e.ts', 'b skipped', 1);
    const filtered = makeTest('tests/c.e2e.ts', 'c filtered', 0);

    const pairs = [
      makePair(setup),
      makePair(a1),
      makePair(a2),
      makePair(b1),
      makePair(skipped, {
        disposition: 'skip',
        skip: { cause: 'explicit', reason: 'skipped' },
      }),
      makePair(filtered, {
        disposition: 'filtered',
        skip: { cause: 'filtered', reason: 'tags' },
      }),
    ];
    const selection: Selection = { pairs, perTarget: [{ target, pairs }] };
    const collection: Collection = {
      files: [
        makeFile('tests/a.e2e.ts', [a1, a2]),
        makeFile('tests/auth.setup.e2e.ts', [setup]),
        makeFile('tests/b.e2e.ts', [b1, skipped]),
        makeFile('tests/c.e2e.ts', [filtered]),
      ],
      tests: [a1, a2, setup, b1, skipped, filtered],
      nearMisses: [],
      unmatchedPositionals: [],
      uncollected: [],
    };

    const plans = buildWorkPlans(selection, collection, '/project', 4);
    expect(plans).toHaveLength(1);
    const plan = plans[0]!;
    expect(plan.setupUnits).toHaveLength(1);
    expect(plan.setupUnits[0]!.kind).toBe('setup');
    expect(plan.setupUnits[0]!.pairs.map((pair) => pair.test.title)).toEqual(['login']);
    expect(plan.fileUnits.map((unit) => unit.file)).toEqual(['tests/a.e2e.ts', 'tests/b.e2e.ts']);
    expect(plan.fileUnits[0]!.pairs.map((pair) => pair.test.title)).toEqual(['a one', 'a two']);
    expect(plan.fileUnits[1]!.pairs.map((pair) => pair.test.title)).toEqual(['b one']);
    expect(plan.immediate.map((pair) => pair.test.title)).toEqual(['b skipped', 'c filtered']);
  });
});

describe('buildWorkPlans with parallel scopes', () => {
  const FILE = 'tests/a.e2e.ts';
  const inParallel = { declared: true, ordered: undefined, suiteHooks: false };

  function unitsOf(tests: readonly CollectedTest[], options: { workers?: number; target?: ResolvedTarget; pairs?: TestTargetPair[] } = {}): string[][] {
    const on = options.target ?? target;
    const pairs = options.pairs ?? tests.map((test) => makePair(test, { target: on }));
    const collection: Collection = { files: [makeFile(FILE, [...tests])], tests: [...tests], nearMisses: [], unmatchedPositionals: [], uncollected: [] };
    const [plan] = buildWorkPlans({ pairs, perTarget: [{ target: on, pairs }] }, collection, '/project', options.workers ?? 4);
    return plan!.fileUnits.map((unit) => unit.pairs.map((pair) => pair.test.title));
  }

  function planOf(tests: CollectedTest[]): TargetWorkPlan {
    const pairs = tests.map((test) => makePair(test));
    const collection: Collection = { files: [makeFile(FILE, tests)], tests, nearMisses: [], unmatchedPositionals: [], uncollected: [] };
    return buildWorkPlans({ pairs, perTarget: [{ target, pairs }] }, collection, '/project', 4)[0]!;
  }

  it('gives each parallel test its own unit with id, share, and split flag, keeping plain tests in one unit', () => {
    const cut = planOf([
      makeTest(FILE, 'plain 1', 0),
      makeTest(FILE, 'parallel 1', 1, { parallel: inParallel }),
      makeTest(FILE, 'plain 2', 2),
      makeTest(FILE, 'parallel 2', 3, { parallel: inParallel }),
    ]);
    expect(cut.fileUnits.map((unit) => unit.pairs.map((pair) => pair.test.title))).toEqual([
      ['plain 1', 'plain 2'],
      ['parallel 1'],
      ['parallel 2'],
    ]);
    expect(cut.fileUnits.map((unit) => unit.id)).toEqual([`file::web::${FILE}`, `file::web::${FILE}::1`, `file::web::${FILE}::2`]);
    expect(cut.fileUnits.map((unit) => unit.share)).toEqual([0.5, 0.25, 0.25]);
    expect(cut.fileUnits.map((unit) => unit.split)).toEqual([true, true, true]);

    const whole = planOf([makeTest(FILE, 'one', 0), makeTest(FILE, 'two', 1)]);
    expect(whole.fileUnits.map((unit) => [unit.id, unit.share, unit.split])).toEqual([[`file::web::${FILE}`, 1, false]]);
  });

  it('splits files under fullyParallel unless a file declares parallel: false', () => {
    const on = { ...target, fullyParallel: true };
    const plain = [makeTest(FILE, 'one', 0), makeTest(FILE, 'two', 1)];
    expect(unitsOf(plain, { target: on })).toEqual([['one'], ['two']]);
    expect(unitsOf(plain)).toEqual([['one', 'two']]);

    const whole = { declared: false, ordered: 'file', suiteHooks: false };
    const ordered = [makeTest(FILE, 'one', 0, { parallel: whole }), makeTest(FILE, 'two', 1, { parallel: whole })];
    const pairs = ordered.flatMap((test) => [0, 1].map((repeat) => makePair(test, { target: on, repeat })));
    expect(unitsOf(ordered, { target: on, pairs })).toEqual([['one', 'one', 'two', 'two']]);
  });

  it('keeps ordered scopes and test repeats in one unit per agent', () => {
    const serial = { declared: true, ordered: 'group-0', suiteHooks: false };
    const ordered = { declared: true, ordered: 'group-1', suiteHooks: false };
    const tests = [
      makeTest(FILE, 'step 1', 0, { parallel: serial }),
      makeTest(FILE, 'alone', 1, { parallel: inParallel }),
      makeTest(FILE, 'step 2', 2, { parallel: serial }),
      makeTest(FILE, 'ordered 1', 3, { parallel: ordered }),
      makeTest(FILE, 'ordered 2', 4, { parallel: ordered }),
    ];
    expect(unitsOf(tests)).toEqual([['step 1', 'step 2'], ['alone'], ['ordered 1', 'ordered 2']]);

    const pairs = [0, 1].flatMap((repeat) =>
      ['fast', 'smart'].flatMap((agent) =>
        [tests[0]!, tests[1]!, tests[2]!].map((test) => makePair(test, { agent, repeat })),
      ),
    );
    const collection: Collection = { files: [makeFile(FILE, [tests[0]!, tests[1]!, tests[2]!])], tests: [tests[0]!, tests[1]!, tests[2]!], nearMisses: [], unmatchedPositionals: [], uncollected: [] };
    const [plan] = buildWorkPlans({ pairs, perTarget: [{ target, pairs }] }, collection, '/project', 4);
    expect(plan!.fileUnits.map((unit) => unit.pairs.map((pair) => `${pair.test.title}@${pair.agent}@${pair.repeat}`))).toEqual([
      ['step 1@fast@0', 'step 1@fast@1', 'step 2@fast@0', 'step 2@fast@1'],
      ['step 1@smart@0', 'step 1@smart@1', 'step 2@smart@0', 'step 2@smart@1'],
      ['alone@fast@0', 'alone@fast@1'],
      ['alone@smart@0', 'alone@smart@1'],
    ]);
  });

  it('batches parallel tests with suite hooks across workers while keeping unhooked parallel tests separate', () => {
    const hooked = { declared: true, ordered: undefined, suiteHooks: true };
    const tests = Array.from({ length: 5 }, (_, index) => makeTest(FILE, `hooked ${index}`, index, { parallel: hooked }));
    expect(unitsOf(tests, { workers: 2 })).toEqual([['hooked 0', 'hooked 1', 'hooked 2'], ['hooked 3', 'hooked 4']]);
    expect(unitsOf(tests, { workers: 4 })).toEqual([['hooked 0', 'hooked 1'], ['hooked 2'], ['hooked 3'], ['hooked 4']]);
    expect(unitsOf(tests, { workers: 8 })).toEqual(tests.map((test) => [test.title]));

    const mixed = [
      makeTest(FILE, 'plain', 0),
      makeTest(FILE, 'one', 1, { parallel: inParallel }),
      makeTest(FILE, 'two', 2, { parallel: inParallel }),
      makeTest(FILE, 'hooked 1', 3, { parallel: hooked }),
      makeTest(FILE, 'hooked 2', 4, { parallel: hooked }),
    ];
    expect(unitsOf(mixed, { workers: 1 })).toEqual([['plain'], ['one'], ['two'], ['hooked 1', 'hooked 2']]);
  });

  it('keeps hooked test repeats in the test unit and never mixes agents across hooked units', () => {
    const hooked = { declared: true, ordered: undefined, suiteHooks: true };
    const tests = [makeTest(FILE, 'a', 0, { parallel: hooked }), makeTest(FILE, 'b', 1, { parallel: hooked })];
    const pairs = tests.flatMap((test) => ['fast', 'smart'].flatMap((agent) => [0, 1].map((repeat) => makePair(test, { agent, repeat }))));
    const collection: Collection = { files: [makeFile(FILE, tests)], tests, nearMisses: [], unmatchedPositionals: [], uncollected: [] };

    const [twoWorkers] = buildWorkPlans({ pairs, perTarget: [{ target, pairs }] }, collection, '/project', 2);
    expect(twoWorkers!.fileUnits.map((unit) => unit.pairs.map((pair) => `${pair.test.title}@${pair.agent}@${pair.repeat}`))).toEqual([
      ['a@fast@0', 'a@fast@1'],
      ['a@smart@0', 'a@smart@1'],
      ['b@fast@0', 'b@fast@1'],
      ['b@smart@0', 'b@smart@1'],
    ]);

    const [oneWorker] = buildWorkPlans({ pairs, perTarget: [{ target, pairs }] }, collection, '/project', 1);
    expect(oneWorker!.fileUnits.map((unit) => unit.pairs.map((pair) => `${pair.test.title}@${pair.agent}@${pair.repeat}`))).toEqual([
      ['a@fast@0', 'a@fast@1', 'b@fast@0', 'b@fast@1'],
      ['a@smart@0', 'a@smart@1', 'b@smart@0', 'b@smart@1'],
    ]);
  });

  it('cuts the files again when prepare reports fewer workers', () => {
    const hooked = { declared: true, ordered: undefined, suiteHooks: true };
    const other = 'tests/b.e2e.ts';
    const tests = [
      ...Array.from({ length: 4 }, (_, index) => makeTest(FILE, `hooked ${index}`, index, { parallel: hooked })),
      makeTest(other, 'one', 0, { parallel: inParallel }),
      makeTest(other, 'two', 1, { parallel: inParallel }),
    ];
    const pairs = tests.map((test) => makePair(test));
    const collection: Collection = {
      files: [makeFile(FILE, tests.slice(0, 4)), makeFile(other, tests.slice(4))],
      tests,
      nearMisses: [],
      unmatchedPositionals: [],
      uncollected: [],
    };
    const [plan] = buildWorkPlans({ pairs, perTarget: [{ target, pairs }] }, collection, '/project', 4);
    expect(plan!.fileUnits).toHaveLength(6);
    const titles = (capped: TargetWorkPlan): string[][] => capped.fileUnits.map((unit) => unit.pairs.map((pair) => pair.test.title));
    expect(titles(withWorkerCap(plan!, 2))).toEqual([['hooked 0', 'hooked 1'], ['hooked 2', 'hooked 3'], ['one'], ['two']]);
    const one = withWorkerCap(plan!, 1);
    expect(titles(one)).toEqual([['hooked 0', 'hooked 1', 'hooked 2', 'hooked 3'], ['one'], ['two']]);
    expect(one.workers).toBe(1);
    expect(one.fileUnits.map((unit) => [unit.id, unit.share])).toEqual([[`file::web::${FILE}`, 1], [`file::web::${other}`, 0.5], [`file::web::${other}::1`, 0.5]]);
  });

  it('ranks a unit that holds part of a file by that part of the time the file took', () => {
    const other = 'tests/b.e2e.ts';
    const tests = [
      ...Array.from({ length: 3 }, (_, index) => makeTest(FILE, `part ${index}`, index, { parallel: inParallel })),
      makeTest(other, 'whole', 0),
    ];
    const pairs = tests.map((test) => makePair(test));
    const collection: Collection = {
      files: [makeFile(FILE, tests.slice(0, 3)), makeFile(other, tests.slice(3))],
      tests,
      nearMisses: [],
      unmatchedPositionals: [],
      uncollected: [],
    };
    const plans = buildWorkPlans({ pairs, perTarget: [{ target, pairs }] }, collection, '/project', 4);
    const durations = new Map([[FILE, 9_000], [other, 5_000]]);
    const [ordered] = orderWorkPlans(plans, { relevanceOf: () => 0, durationOf: (_, file) => durations.get(file) });
    expect(ordered!.fileUnits.map((unit) => unit.pairs[0]!.test.title)).toEqual(['whole', 'part 0', 'part 1', 'part 2']);
  });

  it('keeps the file of tests registered in memory whole, since nothing can import it again', () => {
    const tests = [makeTest(FILE, 'one', 0, { parallel: inParallel }), makeTest(FILE, 'two', 1, { parallel: inParallel })];
    const pairs = tests.map((test) => makePair(test));
    const collection: Collection = { files: [makeFile(FILE, tests)], tests, nearMisses: [], unmatchedPositionals: [], uncollected: [] };
    const [plan] = buildWorkPlans({ pairs, perTarget: [{ target, pairs }] }, collection, '/project', 4, FILE);
    expect(plan!.fileUnits.map((unit) => unit.pairs.map((pair) => pair.test.title))).toEqual([['one', 'two']]);
  });

  it('plans a worker slot per unit up to the run\'s workers, whatever the engine', () => {
    const tests = Array.from({ length: 3 }, (_, index) => makeTest(FILE, `test ${index}`, index, { parallel: inParallel }));
    const pairs = tests.map((test) => makePair(test));
    const collection: Collection = { files: [makeFile(FILE, tests)], tests, nearMisses: [], unmatchedPositionals: [], uncollected: [] };
    const [plan] = buildWorkPlans({ pairs, perTarget: [{ target, pairs }] }, collection, '/project', 4);
    expect(plan!.fileUnits).toHaveLength(3);
    expect(plannedSlots(plan!, 8)).toBe(3);
    expect(plannedSlots(plan!, 2)).toBe(2);
    expect(plannedSlots({ ...plan!, workers: 1 }, 8)).toBe(3);
  });
});

describe('orderWorkPlans', () => {
  const idOf = (file: string, index = 0): string => `test::${file}::${file}#${index}`;

  function plansFor(files: Readonly<Record<string, readonly string[]>>, testsPerFile = 1): TargetWorkPlan[] {
    const all = [...new Set(Object.values(files).flat())];
    const tests = new Map(all.map((file) => [file, Array.from({ length: testsPerFile }, (_, index) => makeTest(file, `${file}#${index}`, index))]));
    const perTarget = Object.entries(files).map(([name, names], index) => {
      const named: ResolvedTarget = { ...target, name, index };
      return { target: named, pairs: names.flatMap((file) => tests.get(file)!.map((test) => makePair(test, { target: named }))) };
    });
    const collection: Collection = {
      files: all.map((file) => makeFile(file, tests.get(file)!)),
      tests: [...tests.values()].flat(),
      nearMisses: [],
      unmatchedPositionals: [],
      uncollected: [],
    };
    return buildWorkPlans({ pairs: perTarget.flatMap((entry) => entry.pairs), perTarget }, collection, '/project', 4);
  }

  const dispatched = (plans: readonly TargetWorkPlan[]): [string, string[]][] => plans.map((plan) => [plan.target.name, plan.fileUnits.map((unit) => unit.file)]);

  const untimed = (): undefined => undefined;

  it('orders files by relevance band, then untimed first, then longest duration, breaking ties in collection order', () => {
    const files = [
      'tests/a.e2e.ts',
      'tests/b.e2e.ts',
      'tests/c.e2e.ts',
      'tests/d.e2e.ts',
      'tests/e.e2e.ts',
      'tests/f.e2e.ts',
      'tests/g.e2e.ts',
      'tests/h.e2e.ts',
    ];
    const scores: Record<string, number> = {
      [idOf('tests/a.e2e.ts')]: 0.9,
      [idOf('tests/b.e2e.ts')]: 0.8,
      [idOf('tests/c.e2e.ts')]: 0.5,
      [idOf('tests/d.e2e.ts')]: 0.49,
      [idOf('tests/e.e2e.ts')]: 0.24,
    };
    const durations: Record<string, number> = {
      'tests/a.e2e.ts': 100,
      'tests/b.e2e.ts': 900,
      'tests/c.e2e.ts': 10,
      'tests/d.e2e.ts': 5000,
      'tests/e.e2e.ts': 100,
      'tests/h.e2e.ts': 100,
    };
    const plans = orderWorkPlans(plansFor({ web: files }), {
      relevanceOf: (testId) => scores[testId] ?? 0,
      durationOf: (_targetName, file) => durations[file],
    });
    expect(dispatched(plans)).toEqual([[
      'web',
      [
        'tests/b.e2e.ts',
        'tests/a.e2e.ts',
        'tests/c.e2e.ts',
        'tests/d.e2e.ts',
        'tests/f.e2e.ts',
        'tests/g.e2e.ts',
        'tests/e.e2e.ts',
        'tests/h.e2e.ts',
      ],
    ]]);
  });

  it('ranks a file by the likeliest of its tests, and a test no one scored as 0', () => {
    const files = ['tests/a.e2e.ts', 'tests/b.e2e.ts', 'tests/c.e2e.ts'];
    const scores: Record<string, number> = {
      [idOf('tests/a.e2e.ts', 0)]: 0.3,
      [idOf('tests/a.e2e.ts', 1)]: 0.4,
      [idOf('tests/b.e2e.ts', 1)]: 0.8,
    };
    const plans = orderWorkPlans(plansFor({ web: files }, 2), { relevanceOf: (testId) => scores[testId] ?? 0, durationOf: untimed });
    expect(dispatched(plans)).toEqual([['web', ['tests/b.e2e.ts', 'tests/a.e2e.ts', 'tests/c.e2e.ts']]]);
  });

  it('orders targets by their likeliest unit, keeping config order on ties and for empty targets', () => {
    const scores: Record<string, number> = {
      [idOf('tests/c.e2e.ts')]: 0.3,
      [idOf('tests/d.e2e.ts')]: 0.9,
      [idOf('tests/g.e2e.ts')]: 0.3,
    };
    const plans = orderWorkPlans(
      plansFor({
        web: ['tests/a.e2e.ts', 'tests/b.e2e.ts'],
        empty: [],
        ios: ['tests/c.e2e.ts', 'tests/e.e2e.ts'],
        android: ['tests/f.e2e.ts', 'tests/d.e2e.ts'],
        tablet: ['tests/g.e2e.ts', 'tests/h.e2e.ts'],
      }),
      { relevanceOf: (testId) => scores[testId] ?? 0, durationOf: untimed },
    );
    expect(dispatched(plans)).toEqual([
      ['android', ['tests/d.e2e.ts', 'tests/f.e2e.ts']],
      ['ios', ['tests/c.e2e.ts', 'tests/e.e2e.ts']],
      ['tablet', ['tests/g.e2e.ts', 'tests/h.e2e.ts']],
      ['web', ['tests/a.e2e.ts', 'tests/b.e2e.ts']],
      ['empty', []],
    ]);
  });
});

describe('result helpers', () => {
  it('nonRunResult and unstartedResult preserve selection and skip info', () => {
    const test = makeTest('tests/a.e2e.ts', 'x', 0);
    const skipPair = makePair(test, {
      disposition: 'skip',
      skip: { cause: 'explicit', reason: 'skipped' },
    });
    const filteredPair = makePair(test, { disposition: 'filtered', skip: undefined });
    expect(nonRunResult(skipPair)).toMatchObject({ status: 'skipped', selected: true });
    expect(nonRunResult(filteredPair)).toMatchObject({
      status: 'skipped',
      selected: false,
      skip: { cause: 'filtered' },
    });
    expect(unstartedResult(makePair(test), { cause: 'infrastructure-unavailable', reason: 'worker crashed' })).toMatchObject({
      status: 'skipped',
      selected: true,
      skip: { cause: 'infrastructure-unavailable', reason: 'worker crashed' },
    });
  });

  it('interruptedInPhase names the limit that stopped the run, and only the phase for a plain interrupt', () => {
    const interrupt = (reason?: unknown): AbortSignal => {
      const controller = new AbortController();
      controller.abort(reason);
      return controller.signal;
    };
    expect(interruptedInPhase(interrupt(), 'body')).toBe('run interrupted in phase body');
    expect(interruptedInPhase(interrupt(timeLimitSkip({ ms: 2000, source: '--max-duration' })), 'body')).toBe(
      'run interrupted in phase body: run stopped at its time limit of 2000 ms (--max-duration)',
    );
    expect(interruptedInPhase(interrupt(failureLimitSkip(1, 1)), 'body')).toBe(
      'run interrupted in phase body: run stopped after 1 failure (--max-failures 1)',
    );
  });
});

describe('wire protocol', () => {
  it('round-trips a result record, replacing the target and carrying no test function', () => {
    const test = makeTest('tests/a.e2e.ts', 'x', 0);
    const record: ResultRecord = nonRunResult(makePair(test, {
      disposition: 'skip',
      skip: { cause: 'explicit', reason: 'skipped' },
    }));
    expect('fn' in record.test).toBe(false);
    const wire = JSON.parse(JSON.stringify(encodeResult(record)));
    expect(wire.target).toBeUndefined();
    const decoded = decodeResult(wire, target);
    expect(decoded.target).toBe(target);
    expect(decoded.test.id).toBe(test.id);
    expect(decoded.status).toBe('skipped');
  });
});
